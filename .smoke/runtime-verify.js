/**
 * 运行时验证：用 jsdom 真实加载页面，模拟后端接口，
 * 跑完整初始化流程，检查渲染结果与运行时错误。
 *
 * 用法（需设置 NODE_PATH 指向已安装 jsdom 的目录）：
 *   NODE_PATH=... node runtime-verify.js
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const WS = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(WS, 'public', 'index.html'), 'utf8');

let pass = 0, fail = 0;
const results = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (detail ? ' → ' + detail : '')); }
  results.push({ name, ok: !!cond });
}

/* ---------- 构造模拟数据 ---------- */
const d = (s) => new Date(s + 'T00:00:00').getTime();
const DEMO_POINTS = [];
// 生成 500 个交易日（从 2024-09 到 2026-09），净值在 2.0~3.2 之间波动
let nav = 3.2;
for (let i = 0, t = d('2024-09-02'); t <= d('2026-09-11'); t += 24 * 3600 * 1000) {
  const wd = new Date(t).getDay();
  if (wd === 0 || wd === 6) continue;
  nav = Math.max(1.5, nav + (Math.sin(i / 7) * 0.012 - 0.0009));
  // ac = 累计净值：这里让「累计每份分红」恒定 0.5，用于走通分红修正分支且不影响原口径期望值
  DEMO_POINTS.push({
    ts: t,
    nav: Number(nav.toFixed(4)),
    daily: Number((Math.sin(i / 3) * 1.2).toFixed(2)),
    ac: Number((nav + 0.5).toFixed(4))
  });
  i++;
}
const LAST = DEMO_POINTS[DEMO_POINTS.length - 1];

const FUND_DETAIL = {
  ok: true,
  data: {
    code: '110022',
    name: '易方达消费行业股票',
    points: DEMO_POINTS,
    updatedAt: LAST.ts,
    inceptionTs: DEMO_POINTS[0].ts,
    full: true,
    divDays: 0
  }
};
const SEARCH_RESULT = { ok: true, data: [{ code: '110022', name: '易方达消费行业股票' }] };
// v2.17：模拟指数日 K（成立以来最大回撤 = -25%：1.0 → 2.0 → 1.5）
const IDX_POINTS = [
  { ts: d('2024-01-02'), nav: 1.0 },
  { ts: d('2024-06-03'), nav: 2.0 },
  { ts: d('2024-12-02'), nav: 1.5 }
];
// v2.17.1：深跌测试基金（1.0 → 1.2 → 0.8：成立以来最大回撤 = 当前回撤 = -33.33%）
// 用于验证「建议买卖」信号（回撤1/3 + 较上次买入）与忽略 / 恢复；时间戳取当地零点，与记录日期对齐
const DEEP_PTS = (function () {
  const d0 = new Date();
  d0.setHours(0, 0, 0, 0);
  const t0 = d0.getTime();
  return [
    { ts: t0 - 300 * 86400000, nav: 1.0 },
    { ts: t0 - 200 * 86400000, nav: 1.2 },
    { ts: t0 - 1 * 86400000, nav: 0.8 }
  ];
})();
const DEEP_FUND = {
  ok: true,
  data: {
    code: '888881', name: '深跌测试基金', points: DEEP_PTS,
    updatedAt: DEEP_PTS[2].ts, inceptionTs: DEEP_PTS[0].ts, full: true, divDays: 0
  }
};
// v2.19：上涨测试基金（1.0 → 1.2 → 1.0 → 2.0 → 1.5 → 1.95）
// 成立以来最大涨幅 +100%（1.0 → 2.0），当前上涨 +95%（本轮低点 1.0 在 t-200，至今无卖出）；
// 当前回撤仅 -2.5%（远低于最大回撤 25% 的 1/3）→ 只应命中「卖出·上涨1/3」
const RISE_PTS = (function () {
  const d0 = new Date();
  d0.setHours(0, 0, 0, 0);
  const t0 = d0.getTime();
  return [
    { ts: t0 - 300 * 86400000, nav: 1.0 },
    { ts: t0 - 250 * 86400000, nav: 1.2 },
    { ts: t0 - 200 * 86400000, nav: 1.0 },
    { ts: t0 - 100 * 86400000, nav: 2.0 },
    { ts: t0 - 50 * 86400000, nav: 1.5 },
    { ts: t0 - 1 * 86400000, nav: 1.95 }
  ];
})();
const RISE_FUND = {
  ok: true,
  data: {
    code: '888882', name: '上涨测试基金', points: RISE_PTS,
    updatedAt: RISE_PTS[5].ts, inceptionTs: RISE_PTS[0].ts, full: true, divDays: 0
  }
};

/* ---------- 捕获运行时错误 ---------- */
const errors = [];
const vc = new VirtualConsole();
vc.on('jsdomError', (e) => errors.push('jsdomError: ' + (e.message || e)));
vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));
vc.on('warn', () => {});
vc.on('log', () => {});
vc.on('info', () => {});
vc.on('debug', () => {});

/* ---------- 模拟 fetch ----------
   记录走 /api/store（含 rev 并发校验），净值缓存走 /api/nav（单只增量写入） */
function makeFetch(storeRef, navRef) {
  return function (url, opts) {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';

    if (u.indexOf('/api/store') === 0 && method === 'GET') {
      return Promise.resolve(jsonRes({ ok: true, rev: storeRef.rev || 0, data: storeRef.data }));
    }
    if (u.indexOf('/api/store') === 0 && method === 'POST') {
      try {
        const body = JSON.parse(opts.body);
        if (typeof body.rev === 'number' && typeof storeRef.rev === 'number' && body.rev !== storeRef.rev) {
          return Promise.resolve(jsonRes({ ok: false, conflict: true, rev: storeRef.rev, data: storeRef.data }));
        }
        storeRef.data = body;
        storeRef.rev = (storeRef.rev || 0) + 1;
      } catch (e) {}
      return Promise.resolve(jsonRes({ ok: true, rev: storeRef.rev }));
    }
    if (u.indexOf('/api/nav') === 0) {
      const qm = u.match(/code=(\d+)/);
      if (method === 'GET') {
        return Promise.resolve(jsonRes({ ok: true, data: { funds: navRef.funds } }));
      }
      if (method === 'POST') {
        const body = JSON.parse(opts.body);
        if (qm) navRef.funds[qm[1]] = body;
        else navRef.funds = body.funds || {};
        return Promise.resolve(jsonRes({ ok: true }));
      }
      if (method === 'DELETE') {
        if (qm) delete navRef.funds[qm[1]];
        else navRef.funds = {};
        return Promise.resolve(jsonRes({ ok: true }));
      }
    }
    if (u.indexOf('/api/fund/search') === 0) {
      return Promise.resolve(jsonRes(SEARCH_RESULT));
    }
    if (u.indexOf('/api/fund/nav') === 0) {
      // 回显请求的基金代码，便于测试「多只基金」场景；888881 返回深跌测试基金
      const cm = u.match(/code=(\d+)/);
      const reqCode = cm ? cm[1] : '110022';
      if (reqCode === '888881') return Promise.resolve(jsonRes(DEEP_FUND));
      if (reqCode === '888882') return Promise.resolve(jsonRes(RISE_FUND));
      if (reqCode === '110020') {
        // v2.17.2：名称含「沪深300」→ 自动匹配 idx:000300
        return Promise.resolve(jsonRes({
          ok: true,
          data: Object.assign({}, FUND_DETAIL.data, { code: '110020', name: '易方达沪深300ETF联接A' })
        }));
      }
      return Promise.resolve(jsonRes({
        ok: true,
        data: Object.assign({}, FUND_DETAIL.data, { code: reqCode })
      }));
    }
    if (u.indexOf('/api/index/kline') === 0) {
      const cm = u.match(/code=(\d+)/);
      const reqCode = cm ? cm[1] : '000300';
      return Promise.resolve(jsonRes({
        ok: true,
        data: { code: reqCode, name: '测试指数' + reqCode, points: IDX_POINTS }
      }));
    }
    return Promise.resolve(jsonRes({ ok: false, error: '未模拟的接口: ' + u }));
  };
}
function jsonRes(obj) {
  return { ok: true, status: 200, json: () => Promise.resolve(obj) };
}

/* ---------- 启动 jsdom ---------- */
const storeRef = { data: null, rev: 0 };   // 记录文件（服务端初始为空）
const navRef = { funds: {} };              // 净值缓存文件（服务端初始为空）

const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  url: 'http://127.0.0.1:8765/',
  virtualConsole: vc,
  beforeParse(window) {
    window.fetch = makeFetch(storeRef, navRef);
    window.AbortController = window.AbortController || function () {
      this.signal = {}; this.abort = function () {};
    };
    // 模拟 matchMedia
    window.matchMedia = window.matchMedia || function () {
      return { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} };
    };
  }
});

const { window } = dom;
const doc = window.document;

/* ---------- 等待初始化完成 ---------- */
function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

(async function main() {
  console.log('\n' + '='.repeat(58));
  console.log('  运行时验证（jsdom 真实加载）');
  console.log('='.repeat(58));

  // 等待 boot() 的 Promise 链完成（Store.init → save → refreshAll → loadFundNav）
  await wait(1500);

  console.log('\n【1】初始化与首屏渲染');

  check('document.readyState = complete', doc.readyState === 'complete', doc.readyState);

  const todayZone = doc.getElementById('todayZone');
  check('todayZone 有内容（非空白首屏）',
        todayZone && todayZone.innerHTML.trim().length > 0,
        'len=' + (todayZone ? todayZone.innerHTML.length : 'null'));

  const recRows = doc.querySelectorAll('#recBody tr');
  check('买入记录表已渲染（示例数据）', recRows.length > 0, 'rows=' + recRows.length);

  const recCount = doc.getElementById('recCount');
  check('记录数文案已更新', recCount && /\d+\s*笔/.test(recCount.textContent),
        recCount ? recCount.textContent : 'null');

  check('示例数据已写入存储（含 5 条：4 买 1 卖）',
        storeRef.data && storeRef.data.records && storeRef.data.records.length === 5 &&
        storeRef.data.records.filter(function (r) { return r.type === 'sell'; }).length === 1,
        storeRef.data && storeRef.data.records ? 'records=' + storeRef.data.records.length : 'no store');

  const fundMeta = doc.getElementById('fundMeta');
  check('基金信息条已显示', fundMeta && (fundMeta.getAttribute('class') || '').indexOf('show') >= 0);

  console.log('\n【1b】我的基金表格');

  const fundRows = doc.querySelectorAll('#fundBody tr');
  check('基金表格行已渲染（示例基金）', fundRows.length >= 1, 'rows=' + fundRows.length);
  if (fundRows.length) {
    const rowText = fundRows[0].textContent;
    check('行含基金名与代码',
          rowText.indexOf('易方达消费行业股票') >= 0 && rowText.indexOf('110022') >= 0,
          rowText.slice(0, 80));
    check('当前基金行高亮',
          (fundRows[0].getAttribute('class') || '').indexOf('current') >= 0,
          fundRows[0].getAttribute('class'));
    check('行含百分比数值（盈亏/回撤）', /[-+]?\d+(\.\d+)?%/.test(rowText), rowText.slice(0, 100));
    check('行可拖拽（手动排序模式）', fundRows[0].getAttribute('draggable') === 'true');
  }
  const fundHead = doc.querySelector('#fundTable thead');
  check('表头含「较前次买入 / 较前次卖出」「最大回撤」与「建议买卖」列（标题已缩短）',
        !!fundHead && fundHead.textContent.indexOf('较前次买入') >= 0 &&
        fundHead.textContent.indexOf('较前次卖出') >= 0 &&
        fundHead.textContent.indexOf('最大回撤') >= 0 &&
        fundHead.textContent.indexOf('建议买卖') >= 0 &&
        !!doc.querySelector('#fundBody select[data-mdd-code]'),
        fundHead ? fundHead.textContent.slice(0, 120) : 'null');
  check('表头已删除「笔数」与「顾比信号」列',
        !!fundHead && fundHead.textContent.indexOf('笔数') < 0 &&
        fundHead.textContent.indexOf('顾比信号') < 0,
        fundHead ? fundHead.textContent.slice(0, 120) : 'null');
  check('表头含「净值日」列（位于基金与较前次买入之间）',
        !!fundHead && fundHead.textContent.indexOf('净值日') > fundHead.textContent.indexOf('基金') &&
        fundHead.textContent.indexOf('净值日') < fundHead.textContent.indexOf('较前次买入'),
        fundHead ? fundHead.textContent.slice(0, 120) : 'null');
  check('表头不再出现「浮动盈亏」', !!fundHead && fundHead.textContent.indexOf('浮动盈亏') < 0);
  {
    // 示例数据：4 买 1 卖均在 110022 → 两列都应有数值（非 —）
    const cells = fundRows.length ? fundRows[0].querySelectorAll('td') : [];
    const buyCell = fundRows.length ? fundRows[0].querySelector('[data-label="相较于前次买入"]') : null;
    const sellCell = fundRows.length ? fundRows[0].querySelector('[data-label="相较于前次卖出"]') : null;
    check('「相较于前次买入」列有涨跌幅数值',
          !!buyCell && /[-+]?\d+(\.\d+)?%/.test(buyCell.textContent), buyCell ? buyCell.textContent : 'null');
    check('「相较于前次卖出」列有涨跌幅数值',
          !!sellCell && /[-+]?\d+(\.\d+)?%/.test(sellCell.textContent), sellCell ? sellCell.textContent : 'null');
    const sigCell = fundRows.length ? fundRows[0].querySelector('[data-label="建议买卖"]') : null;
    check('行含「建议买卖」单元格', !!sigCell, sigCell ? sigCell.textContent.slice(0, 60) : 'missing');
    check('行不再含「笔数」「顾比信号」单元格',
          !doc.querySelector('#fundBody [data-label="笔数"]') &&
          !doc.querySelector('#fundBody [data-label="顾比信号"]'));
    // 净值日期列：应为 YYYY-MM-DD，且等于净值缓存最后一点的日期
    const navDateCell = fundRows.length ? fundRows[0].querySelector('[data-label="净值日期"]') : null;
    const navPts = (navRef.funds['110022'] && navRef.funds['110022'].points) || [];
    const lastPt = navPts.length ? navPts[navPts.length - 1] : null;
    const expectDate = (function () {
      if (!lastPt) return '';
      const d = new Date(lastPt.ts);
      const p = (n) => (n < 10 ? '0' + n : String(n));
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    })();
    check('行含「净值日期」单元格且为 YYYY-MM-DD',
          !!navDateCell && /^\d{4}-\d{2}-\d{2}$/.test(navDateCell.textContent.trim()),
          navDateCell ? navDateCell.textContent : 'missing');
    check('「净值日期」= 该基金最新净值日（与净值缓存最后一点一致）',
          !!navDateCell && navDateCell.textContent.trim() === expectDate,
          'cell=' + (navDateCell ? navDateCell.textContent.trim() : 'null') + ' expect=' + expectDate);
    check('「净值日期」带「净值数据截至」悬停说明',
          !!navDateCell && /净值数据截至/.test((navDateCell.querySelector('[title]') || {}).title || ''),
          navDateCell ? 'ok' : 'missing');
    // 落后标橙：单元格带 data-stale（0/1），值 = 1 时必须为橙色且说明落后于「应公布的交易日」
    const navDateSpan = navDateCell ? navDateCell.querySelector('[data-stale]') : null;
    const staleFlag = navDateSpan ? navDateSpan.getAttribute('data-stale') : null;
    check('「净值日期」带落后标记 data-stale（0/1）',
          staleFlag === '0' || staleFlag === '1', 'data-stale=' + staleFlag);
    check('data-stale=1 ↔ 标橙色（--warn），二者一致',
          staleFlag === '1'
            ? /var\(--warn\)/.test(navDateSpan.getAttribute('style') || '')
            : !/var\(--warn\)/.test(navDateSpan ? navDateSpan.getAttribute('style') || '' : 'var(--warn)'),
          'style=' + (navDateSpan ? navDateSpan.getAttribute('style') : 'null'));
    if (staleFlag === '1') {
      check('标橙时悬停说明落后于最近应公布的交易日',
            /落后于最近应公布的交易日 \d{4}-\d{2}-\d{2}/.test(navDateSpan.getAttribute('title') || ''),
            navDateSpan.getAttribute('title'));
    } else {
      check('未标橙时悬停说明不出现「落后」字样',
            !/落后于最近应公布的交易日/.test(navDateSpan ? navDateSpan.getAttribute('title') || '' : 'ok'),
            navDateSpan ? navDateSpan.getAttribute('title') : 'ok');
    }
    check('列数为 9 列（基金 · 净值日期 · 较前次买入 · 较前次卖出 · 最大回撤 · 当前回撤 · 建议买卖 · 操作 + 拖拽）',
          cells.length === 9, 'cells=' + cells.length);
    const curDdCell = fundRows.length ? fundRows[0].querySelector('[data-label="当前回撤"]') : null;
    check('行含「当前回撤」单元格且为百分比',
          !!curDdCell && /[-+]?\d+(\.\d+)?%/.test(curDdCell.textContent),
          curDdCell ? curDdCell.textContent : 'missing');
  }
  check('启动自动升级标记已写入净值缓存',
        !!(navRef.funds['110022'] && navRef.funds['110022'].full === true),
        navRef.funds['110022'] ? 'full=' + navRef.funds['110022'].full : 'no fund');
  check('记录文件只存记录，不再夹带净值缓存',
        !!(storeRef.data && !storeRef.data.funds && Array.isArray(storeRef.data.records)),
        storeRef.data ? Object.keys(storeRef.data).join(',') : 'no store');
  check('净值缓存已写入服务端（含累计净值字段），且数据量不落 localStorage',
        !!(navRef.funds['110022'] && navRef.funds['110022'].points.length > 0 &&
           navRef.funds['110022'].points[0].ac != null),
        navRef.funds['110022'] ? JSON.stringify(navRef.funds['110022'].points[0]) : 'no points');
  {
    const ls = window.localStorage.getItem('wb_fund_workbench_records_v2');
    let lsObj = null;
    try { lsObj = ls ? JSON.parse(ls) : null; } catch (e) {}
    check('localStorage 兜底只存记录（体积可控）',
          !!(lsObj && Array.isArray(lsObj.records) && !lsObj.funds),
          ls ? 'len=' + ls.length : 'empty');
  }

  console.log('\n【1c-】买卖记录表（较上次卖出列）');

  {
    const recRows1 = doc.querySelectorAll('#recBody tr');
    const firstRow = recRows1[0];
    check('记录表每行 9 列（含较上次买入/较上次卖出/操作）', !!firstRow && firstRow.querySelectorAll('td').length === 9,
          firstRow ? 'cells=' + firstRow.querySelectorAll('td').length : 'null');
    let sellRow = null, buyRow = null;
    recRows1.forEach((r) => {
      if (!sellRow && /badge-sell/.test(r.innerHTML)) sellRow = r;
      if (!buyRow && /badge-buy/.test(r.innerHTML)) buyRow = r;
    });
    check('记录表存在买入行与卖出行（示例数据）', !!sellRow && !!buyRow);
    if (sellRow) {
      const cell = sellRow.querySelector('[data-label="较上次卖出"]');
      check('首笔卖出的「较上次卖出」显示基准',
            !!cell && /基准/.test(cell.textContent), cell ? cell.textContent : 'null');
    }
    if (buyRow) {
      const buyCell = buyRow.querySelector('[data-label="较上次卖出"]');
      check('买入行早于全部卖出时「较上次卖出」留空',
            !!buyCell && buyCell.textContent.indexOf('基准') < 0 && buyCell.textContent.indexOf('—') >= 0,
            buyCell ? buyCell.textContent : 'null');
    }
    const recHead = doc.querySelector('#recTable thead');
    check('记录表表头含「较上次买入 / 较上次卖出」',
          !!recHead && recHead.textContent.indexOf('较上次买入') >= 0 &&
          recHead.textContent.indexOf('较上次卖出') >= 0);
  }

  console.log('\n【1c】数据源详情跳转');  // jsdom 未实现 window.open，用 stub 捕获调用参数
  let opened = null;
  window.open = function (url, target) { opened = { url: url, target: target }; return { opener: {} }; };

  const sourceBtn = doc.querySelector('#fundBody button[data-act="source"]');
  check('行内有「详情」按钮', !!sourceBtn, sourceBtn ? sourceBtn.textContent.trim() : 'null');
  if (sourceBtn) {
    const rowCode = (fundRows[0] && fundRows[0].getAttribute('data-code')) || '110022';
    sourceBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    check('点击详情以新标签页打开数据源详情页',
          !!opened && opened.url === 'https://fund.eastmoney.com/' + rowCode + '.html' && opened.target === '_blank',
          JSON.stringify(opened));
  }

  console.log('\n【1d】拖拽排序（事件链路）');

  {
    const fInput = doc.getElementById('fundInput');
    const lBtn = doc.getElementById('btnLoadFund');
    if (fInput && lBtn) {
      fInput.value = '110026';
      lBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(600);
    }
    const rows1 = doc.querySelectorAll('#fundBody tr');
    check('加载第二只基金后表格有 2 行', rows1.length >= 2, 'rows=' + rows1.length);

    if (rows1.length >= 2) {
      check('手动排序模式下行可拖拽',
            rows1[0].getAttribute('draggable') === 'true' && rows1[1].getAttribute('draggable') === 'true');

      const srcRow = rows1[0], dstRow = rows1[1];
      const codeA = srcRow.getAttribute('data-code');
      const codeB = dstRow.getAttribute('data-code');

      srcRow.dispatchEvent(new window.Event('dragstart', { bubbles: true }));
      check('dragstart 后行进入 dragging 态',
            (srcRow.getAttribute('class') || '').indexOf('dragging') >= 0,
            srcRow.getAttribute('class'));

      dstRow.dispatchEvent(new window.MouseEvent('drop', { bubbles: true, clientY: 0 }));
      await wait(300);

      const after = Array.from(doc.querySelectorAll('#fundBody tr')).map((t) => t.getAttribute('data-code'));
      check('drop 后顺序改变（拖拽行移到目标行之后）',
            after.indexOf(codeA) > after.indexOf(codeB),
            codeA + ' / ' + codeB + ' → ' + after.join(' > '));
      check('顺序已随记录持久化',
            !!(storeRef.data && Array.isArray(storeRef.data.fundOrder) &&
               storeRef.data.fundOrder.indexOf(codeA) > storeRef.data.fundOrder.indexOf(codeB)),
            storeRef.data ? JSON.stringify(storeRef.data.fundOrder) : 'no store');
      check('拖拽后退出数值排序模式（恢复手动）',
            !!(storeRef.data && storeRef.data.fundSort && storeRef.data.fundSort.key === ''),
            storeRef.data ? JSON.stringify(storeRef.data.fundSort) : 'no store');

      // 切回 110022，保持后续用例（概览/图表）口径不变
      const backRows = doc.querySelectorAll('#fundBody tr');
      for (let bi = 0; bi < backRows.length; bi++) {
        if (backRows[bi].getAttribute('data-code') === '110022') {
          const nameEl = backRows[bi].querySelector('[data-act="switch"]');
          if (nameEl) nameEl.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
          break;
        }
      }
      await wait(300);
      check('测试后已切回 110022', /110022/.test(doc.getElementById('metaCode').textContent),
            doc.getElementById('metaCode').textContent);
    }
  }

  console.log('\n【1d】表头排序（含最大回撤回归）');

  {
    // v2.17：「最大回撤」改为每行各自的参照下拉（默认自身），不再参与排序；「相较于前次买入/卖出」仍可排序
    check('「最大回撤」每行带参照下拉（data-mdd-code）、表头无 data-sort=mdd',
          !!doc.querySelector('#fundBody select[data-mdd-code]') && !doc.querySelector('#fundTable th[data-sort="mdd"]'));
    const sortTh = doc.querySelector('#fundTable th[data-sort="vsSell"]');
    check('「相较于前次卖出」表头可排序（data-sort=vsSell）', !!sortTh);
    if (sortTh) {
      const arrowHost = sortTh;
      sortTh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(200);
      check('点击后可排序（key=vsSell / desc）',
            !!(storeRef.data && storeRef.data.fundSort && storeRef.data.fundSort.key === 'vsSell' &&
               storeRef.data.fundSort.dir === 'desc'),
            storeRef.data ? JSON.stringify(storeRef.data.fundSort) : 'no store');
      check('降序箭头已标记',
            arrowHost.querySelector('.sort-arrow').textContent === '▼',
            arrowHost.querySelector('.sort-arrow').textContent);
      check('排序模式下行不再可拖拽',
            doc.querySelector('#fundBody tr').getAttribute('draggable') !== 'true');

      // 升序
      sortTh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(200);
      check('再点切换为升序',
            !!(storeRef.data && storeRef.data.fundSort && storeRef.data.fundSort.key === 'vsSell' &&
               storeRef.data.fundSort.dir === 'asc'),
            storeRef.data ? JSON.stringify(storeRef.data.fundSort) : 'no store');

      // 恢复手动
      sortTh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(200);
      check('第三次点击恢复手动拖拽模式',
            !!(storeRef.data && storeRef.data.fundSort && storeRef.data.fundSort.key === ''),
            storeRef.data ? JSON.stringify(storeRef.data.fundSort) : 'no store');

      // 相较于前次买入列同样可排序（抽查一次后恢复）
      const buyTh = doc.querySelector('#fundTable th[data-sort="vsBuy"]');
      if (buyTh) {
        buyTh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(200);
        check('「相较于前次买入」表头可排序',
              !!(storeRef.data && storeRef.data.fundSort && storeRef.data.fundSort.key === 'vsBuy'),
              storeRef.data ? JSON.stringify(storeRef.data.fundSort) : 'no store');
        buyTh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(150);
        buyTh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(150);
        check('抽查后已恢复手动模式',
              !!(storeRef.data && storeRef.data.fundSort && storeRef.data.fundSort.key === ''),
              storeRef.data ? JSON.stringify(storeRef.data.fundSort) : 'no store');
      }
    }
  }

  console.log('\n【2】图表渲染');

  const chartSvg = doc.getElementById('chartSvg');
  const chartEmpty = doc.getElementById('chartEmpty');
  const svgCls = chartSvg ? (chartSvg.getAttribute('class') || '') : '';
  check('图表 SVG 未隐藏', svgCls.indexOf('hidden') < 0, svgCls);
  check('图表 viewBox 已紧凑化（320）',
        (chartSvg.getAttribute('viewBox') || '').indexOf('900 320') >= 0,
        chartSvg.getAttribute('viewBox'));
  const empCls = chartEmpty ? (chartEmpty.getAttribute('class') || '') : '';
  check('空状态已隐藏', empCls.indexOf('hidden') >= 0, empCls);

  const paths = doc.querySelectorAll('#chartSvg path');
  check('净值曲线 path 已绘制', paths.length >= 2, 'paths=' + paths.length);

  const markers = doc.querySelectorAll('#chartSvg [data-marker]');
  check('买入点标记已绘制', markers.length > 0, 'markers=' + markers.length);

  const texts = doc.querySelectorAll('#chartSvg text');
  check('轴刻度与标签已绘制', texts.length >= 8, 'texts=' + texts.length);

  // 检查标注文字里是否有百分比
  let svgText = '';
  texts.forEach((t) => { svgText += t.textContent + '|'; });
  check('买卖点标注含涨跌幅百分比', /[-+]?\d+(\.\d+)?%/.test(svgText) || /基准/.test(svgText),
        svgText.slice(0, 120));
  check('每个买卖点标注两行（买 / 卖各一行）',
        (svgText.match(/买[^|]*\|/g) || []).length >= 2 && /卖[^|]*\|/.test(svgText),
        svgText.slice(0, 200));
  check('标签上无「浮动盈亏」字样（改为较前次口径）', svgText.indexOf('浮动盈亏') < 0);

  const legend = doc.getElementById('chartLegend');
  check('图例已渲染', legend && legend.textContent.indexOf('基金净值') >= 0,
        legend ? legend.textContent.slice(0, 60) : 'null');
  check('图例含顾比两组与卖出点（默认顾比模式）',
        legend && legend.textContent.indexOf('短期组') >= 0 &&
        legend.textContent.indexOf('长期组') >= 0 && legend.textContent.indexOf('卖出点') >= 0,
        legend ? legend.textContent.slice(0, 120) : 'null');
  {
    const dots = legend ? legend.querySelectorAll('.legend-dot') : [];
    const buyDots = Array.prototype.filter.call(dots, (d) => (d.parentNode.textContent || '').trim() === '买入点');
    check('图例中「买入点」只有一条', buyDots.length === 1, 'count=' + buyDots.length);
    check('图例去掉括号说明（买入点（…）/ 卖出点（…））',
          legend && legend.textContent.indexOf('买入点（') < 0 && legend.textContent.indexOf('卖出点（') < 0);
    check('图例含「较前次买入 / 较前次卖出」读数',
          legend && legend.textContent.indexOf('较前次买入') >= 0 && legend.textContent.indexOf('较前次卖出') >= 0,
          legend ? legend.textContent.slice(-160) : 'null');
    check('图例标注「无上次记录时基准取所选区间首日」',
          legend && legend.textContent.indexOf('首日') >= 0);
    check('图例标注了当前区间名（近X月/年 或 成立以来）',
          legend && /近\d+[月年]|成立以来/.test(legend.textContent));
  }

  /* ---- v2.15：净值图纵轴改涨跌幅 + 回撤图 ---- */
  {
    const yTicks = Array.from(doc.querySelectorAll('#chartSvg text[x="53"]'))
      .map((t) => t.textContent);
    check('净值图纵轴刻度为涨跌幅百分比',
          yTicks.length >= 6 && yTicks.every((s) => /^[+-]?\d+\.\d%$/.test(s)),
          yTicks.slice(0, 8).join(','));

    const ddWrap = doc.getElementById('ddWrap');
    const ddSvg = doc.getElementById('ddSvg');
    const ddCap = doc.getElementById('ddCap');
    check('回撤图已显示（未隐藏）',
          !!ddWrap && (ddWrap.getAttribute('class') || '').indexOf('hidden') < 0,
          ddWrap ? ddWrap.getAttribute('class') : 'missing');
    check('回撤曲线已绘制', !!ddSvg && !!ddSvg.querySelector('path[data-role="dd-line"]'));
    const ddTicks = ddSvg ? Array.from(ddSvg.querySelectorAll('text')).map((t) => t.textContent) : [];
    check('回撤图纵轴刻度为百分比且顶格为 0%',
          ddTicks.length >= 4 && ddTicks.every((s) => /^-?\d+\.\d%$/.test(s)) &&
          ddTicks.indexOf('0.0%') >= 0, ddTicks.join(','));
    check('回撤图说明含「回撤」与「当前」读数',
          !!ddCap && ddCap.textContent.indexOf('回撤') >= 0 && ddCap.textContent.indexOf('当前') >= 0,
          ddCap ? ddCap.textContent : 'missing');

    // 当前回撤 = 最新净值相对所选区间（默认「全部」）内最高点
    const pts = (navRef.funds['110022'] && navRef.funds['110022'].points) || [];
    if (pts.length) {
      let mx = -Infinity;
      for (let i = 0; i < pts.length; i++) if (pts[i].nav > mx) mx = pts[i].nav;
      const last = pts[pts.length - 1].nav;
      const expect = ((last - mx) / mx) * 100;
      const cell = doc.querySelector('#fundBody [data-label="当前回撤"]');
      const got = cell ? parseFloat(cell.textContent) : NaN;
      check('「当前回撤」= 最新净值相对区间内最高点',
            !!cell && Math.abs(got - expect) < 0.02, 'cell=' + (cell ? cell.textContent : 'missing') +
            ' expect=' + expect.toFixed(2));
    }

    // ---- v2.17：回撤图上的买卖点 ----
    check('回撤图绘制了买卖点标记（data-dd-marker）',
          !!ddSvg && ddSvg.querySelectorAll('[data-dd-marker]').length > 0,
          'markers=' + (ddSvg ? ddSvg.querySelectorAll('[data-dd-marker]').length : 0));
    check('回撤图买卖点与净值图同日（有买入红圆点与卖出橙菱形）',
          !!ddSvg && !!ddSvg.querySelector('circle[data-dd-marker="buy"]'));

    // ---- 回撤图悬停：与净值图联动（同一套准线与浮层） ----
    {
      const dd = doc.getElementById('ddSvg');
      const chartEl = doc.getElementById('chartSvg');
      const pop = doc.getElementById('popup');
      chartEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 320, right: 900, bottom: 320 });
      dd.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 150, right: 900, bottom: 150 });
      dd.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 450, clientY: 75 }));
      await wait(80);
      check('回撤图悬停显示统一浮层', !!pop && (pop.getAttribute('class') || '').indexOf('show') >= 0,
            pop ? pop.getAttribute('class') : 'null');
      const h = pop ? pop.textContent : '';
      check('统一浮层含 日期 / 单位净值 / 最大回撤 / 较上次买入 / 较上次卖出',
            h.indexOf('日期') >= 0 && h.indexOf('单位净值') >= 0 && h.indexOf('最大回撤') >= 0 &&
            h.indexOf('较上次买入') >= 0 && h.indexOf('较上次卖出') >= 0, h.slice(0, 160));
      check('浮层最大回撤为负值百分比', /最大回撤-\d+\.\d+%/.test(h.replace(/\s+/g, '')), h.slice(-60));
      check('回撤图十字准线已显示',
            !!dd.querySelector('#ddXhair') && dd.querySelector('#ddXhair').style.display !== 'none');
      check('净值图十字准线同步显示（两图联动）',
            !!doc.querySelector('#chartSvg #xhair') &&
            doc.querySelector('#chartSvg #xhair').style.display !== 'none');
      const ddDot = dd.querySelector('#ddXhairDot');
      const navDot = doc.querySelector('#chartSvg #xhairDot');
      check('两图准线横坐标同步（同一交易日）',
            !!ddDot && !!navDot &&
            ddDot.getAttribute('cx') === navDot.getAttribute('cx'),
            'dd=' + (ddDot ? ddDot.getAttribute('cx') : 'null') + ' nav=' + (navDot ? navDot.getAttribute('cx') : 'null'));
      dd.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: true }));
      await wait(50);
      check('移出回撤图后浮层与两图准线都隐藏',
            (pop.getAttribute('class') || '').indexOf('show') < 0 &&
            dd.querySelector('#ddXhair').style.display === 'none' &&
            doc.querySelector('#chartSvg #xhair').style.display === 'none');
    }

    // ---- 切换区间：回撤图说明与表格「当前回撤」同步重算 ----
    {
      const r1y = doc.querySelector('.range-btn[data-range="365"]');
      r1y.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(200);
      const cap = doc.getElementById('ddCap');
      check('切换区间后回撤图说明跟随区间',
            !!cap && cap.textContent.indexOf('近1年') >= 0, cap ? cap.textContent : 'null');

      const cutoff = Date.now() - 365 * 86400000;
      let inR = pts.filter((p) => p.ts >= cutoff);
      if (inR.length < 2) inR = pts.slice(-2);
      let mx2 = -Infinity;
      for (let i = 0; i < inR.length; i++) if (inR[i].nav > mx2) mx2 = inR[i].nav;
      const exp2 = ((inR[inR.length - 1].nav - mx2) / mx2) * 100;
      const cell2 = doc.querySelector('#fundBody [data-label="当前回撤"]');
      check('「当前回撤」随区间重算（近1年）',
            !!cell2 && Math.abs(parseFloat(cell2.textContent) - exp2) < 0.05,
            'cell=' + (cell2 ? cell2.textContent : 'missing') + ' expect=' + exp2.toFixed(2));

      const ddLine = doc.querySelector('#ddSvg path[data-role="dd-line"]');
      check('切换区间后回撤曲线已重绘（区间点数一致）',
            !!ddLine && (ddLine.getAttribute('d').match(/[ML]/g) || []).length === inR.length,
            'pts=' + (ddLine ? (ddLine.getAttribute('d').match(/[ML]/g) || []).length : 0) +
            ' expect=' + inR.length);

      // 复原，避免影响后续断言
      doc.querySelector('.range-btn[data-range="all"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(200);
    }
  }

  /* ---- v2.17：每基金各自「最大回撤」参照 · 建议买卖（顾比只看 1 个月） ---- */
  {
    const rowSel = () => doc.querySelector('#fundBody tr[data-code="110022"] select[data-mdd-code="110022"]');
    const valText = () => {
      const c = doc.querySelector('#fundBody tr[data-code="110022"] [data-label="最大回撤"]');
      return c ? c.textContent : '';
    };
    const firstSel = rowSel();
    check('每行「最大回撤」参照下拉默认「自身」', !!firstSel && firstSel.value === 'self',
          firstSel ? firstSel.value : 'missing');
    check('「最大回撤」下拉不再有「当前基金」这一行（无 value=current 选项）',
          Array.from(doc.querySelectorAll('#fundBody select[data-mdd-code]')).every((s) =>
            !s.querySelector('option[value="current"]') && s.textContent.indexOf('当前基金') < 0),
          firstSel ? firstSel.options.length + ' options' : 'missing');

    const ptsAll = (navRef.funds['110022'] && navRef.funds['110022'].points) || [];
    let mx = -Infinity, ddMin = 0;
    for (let i = 0; i < ptsAll.length; i++) {
      if (ptsAll[i].nav > mx) mx = ptsAll[i].nav;
      ddMin = Math.min(ddMin, (ptsAll[i].nav - mx) / mx * 100);
    }
    check('默认「最大回撤」= 该基金自身成立以来最大回撤',
          Math.abs(parseFloat(valText()) - ddMin) < 0.05, 'cell=' + valText().slice(0, 24) + ' expect=' + ddMin.toFixed(2));

    const sigCell0 = doc.querySelector('#fundBody tr[data-code="110022"] [data-label="建议买卖"]');
    const sigTxt = sigCell0 ? sigCell0.textContent : '';
    check('建议买卖列不再显示「顾比观望」（观望 = 无买卖方向，不提示）',
          doc.querySelector('#fundBody').textContent.indexOf('顾比观望') < 0, sigTxt.slice(0, 80));
    check('建议买卖列只出现 买入 / 卖出 信号（不含金叉 / 死叉）',
          !/观望/.test(doc.querySelector('#fundBody').textContent) &&
          sigTxt.indexOf('金叉') < 0 && sigTxt.indexOf('死叉') < 0, sigTxt.slice(0, 80));

    // 改选指数 000300 → 拉取指数（模拟）+ 该行最大回撤变为指数值 -25%
    const selNow = rowSel();
    selNow.value = 'idx:000300';
    selNow.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(450);
    check('参照改为指数后按基金持久化',
          !!(storeRef.data && storeRef.data.mddRefs && storeRef.data.mddRefs['110022'] === 'idx:000300'),
          storeRef.data ? JSON.stringify(storeRef.data.mddRefs) : 'no store');
    check('改选指数后该行最大回撤 = 指数成立以来最大回撤（-25.00%）',
          valText().indexOf('-25.00%') >= 0, valText().slice(0, 40));
    check('下拉回显选中项为指数', !!rowSel() && rowSel().value === 'idx:000300',
          rowSel() ? rowSel().value : 'missing');

    // 改回自身
    const sel2 = rowSel();
    sel2.value = 'self';
    sel2.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(450);
    check('改回「自身」后显式落库 self（覆盖自动匹配）、数值恢复自身回撤',
          !!(storeRef.data && storeRef.data.mddRefs && storeRef.data.mddRefs['110022'] === 'self') &&
          Math.abs(parseFloat(valText()) - ddMin) < 0.05, valText().slice(0, 40));
  }

  /* ---- 顾比均线（默认模式）：建议面板 + 组带 ---- */
  const adviceEl = doc.getElementById('gmmaAdvice');
  check('顾比建议面板可见且含建议与理由',
        !!adviceEl && (adviceEl.getAttribute('class') || '').indexOf('hidden') < 0 &&
        adviceEl.textContent.indexOf('操作建议') >= 0 && adviceEl.querySelectorAll('li').length >= 1,
        adviceEl ? adviceEl.textContent.slice(0, 140) : 'null');
  check('建议面板含免责说明', !!adviceEl && adviceEl.textContent.indexOf('不构成投资建议') >= 0);
  check('建议面板含历史回放（复权口径 · 定投定位）',
        !!adviceEl && adviceEl.textContent.indexOf('历史回放') >= 0 &&
        adviceEl.textContent.indexOf('不是收益回测') >= 0 &&
        adviceEl.textContent.indexOf('均线按含分红复权净值计算') >= 0 &&
        adviceEl.textContent.indexOf('只调节定投力度') >= 0,
        adviceEl ? adviceEl.textContent.slice(-200) : 'null');
  {
    // v2.19：列表「顾比看多 / 看空」与面板操作建议结论一致（不再是独立 1 个月交叉判断）
    const advBadge = adviceEl ? adviceEl.querySelector('.advice-head .badge') : null;
    const advLabel = advBadge ? advBadge.textContent.trim() : '';
    const sigCell0 = doc.querySelector('#fundBody tr[data-code="110022"] [data-label="建议买卖"]');
    const sigTxt0 = sigCell0 ? sigCell0.textContent : '';
    const expDir = /^买入/.test(advLabel) ? '顾比看多'
      : (/^(卖出|减仓)/.test(advLabel) ? '顾比看空' : '');
    check('列表顾比方向与「顾比均线 · 操作建议」结论一致（买入→看多 / 卖出·减仓→看空 / 持有·观望→不提醒）',
          !!advBadge && (expDir ? sigTxt0.indexOf(expDir) >= 0 : sigTxt0.indexOf('顾比') < 0),
          '建议=' + advLabel + ' / 列表=' + sigTxt0.slice(0, 80));
  }
  {
    const rulesEl = doc.getElementById('signalRules');
    const rowEl = doc.getElementById('adviceRow');
    const kids = rowEl ? Array.from(rowEl.children) : [];
    check('顾比建议右侧存在「提醒买入卖出规则」卡片（DOM 紧跟 #gmmaAdvice）',
          !!rulesEl && !!adviceEl && adviceEl.parentNode === rowEl && rulesEl.parentNode === rowEl &&
          kids.indexOf(rulesEl) === kids.indexOf(adviceEl) + 1 &&
          rulesEl.textContent.indexOf('提醒买入卖出规则') >= 0,
          rulesEl ? rulesEl.textContent.slice(0, 100) : 'missing');
    check('规则卡片列出五类来源（回撤1/3 · 较上次买入 · 上涨1/3 · 较上次卖出 · 顾比方向）且含期间条件',
          !!rulesEl && rulesEl.textContent.indexOf('回撤1/3') >= 0 &&
          rulesEl.textContent.indexOf('较上次买入') >= 0 && rulesEl.textContent.indexOf('较上次卖出') >= 0 &&
          rulesEl.textContent.indexOf('上涨1/3') >= 0 &&
          rulesEl.textContent.indexOf('最大涨幅 × 1/3') >= 0 &&
          rulesEl.textContent.indexOf('本轮上涨期间没有卖出') >= 0 &&
          rulesEl.textContent.indexOf('本轮回撤期间没有买入') >= 0 &&
          rulesEl.textContent.indexOf('顾比看多') >= 0 && rulesEl.textContent.indexOf('顾比看空') >= 0 &&
          rulesEl.textContent.indexOf('与「顾比均线 · 操作建议」一致') >= 0 &&
          rulesEl.textContent.indexOf('近半年') < 0,
          rulesEl ? rulesEl.textContent.slice(0, 160) : 'missing');
    check('规则卡片含顾比减仓 / 复权判定 / 定投定位 / 回撤买点优先说明',
          !!rulesEl && rulesEl.textContent.indexOf('顾比减仓') >= 0 &&
          rulesEl.textContent.indexOf('按含分红复权净值判定') >= 0 &&
          rulesEl.textContent.indexOf('定投定位：只调节追加力度') >= 0 &&
          rulesEl.textContent.indexOf('以买点为主，顾比看空 / 减仓不单独生成卖出信号') >= 0,
          rulesEl ? rulesEl.textContent.slice(0, 220) : 'missing');
    const noneBtn = doc.querySelector('#maModeGroup .range-btn[data-ma="none"]');
    if (noneBtn) {
      noneBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(150);
      check('仅关闭顾比均线时：建议面板隐藏、规则卡片保留并占满整行',
            adviceEl.classList.contains('hidden') && !!rulesEl &&
            (rulesEl.getAttribute('class') || '').indexOf('hidden') < 0 &&
            !!doc.getElementById('adviceRow') &&
            doc.getElementById('adviceRow').classList.contains('no-advice'));
      const gmmaBtnRestore = doc.querySelector('#maModeGroup .range-btn[data-ma="gmma"]');
      if (gmmaBtnRestore) {
        gmmaBtnRestore.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(150);
      }
      check('切回顾比均线后：建议面板恢复可见、规则卡片仍在其右（去掉 no-advice）',
            !adviceEl.classList.contains('hidden') && !!doc.getElementById('adviceRow') &&
            !doc.getElementById('adviceRow').classList.contains('no-advice'));
    }
  }
  check('顾比短期组带已绘制（青色）', !!doc.querySelector('#chartSvg path[fill="#22d3ee"]'));
  check('顾比长期组带已绘制（品红）', !!doc.querySelector('#chartSvg path[fill="#e879f9"]'));

  /* ---- v2.4 起均线仅两档（顾比/关闭），经典模式已移除；点回顾比确认面板稳定 ---- */
  const gmmaMaBtn = doc.querySelector('#maModeGroup .range-btn[data-ma="gmma"]');
  if (gmmaMaBtn) {
    gmmaMaBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
  }
  check('顾比模式下建议面板保持可见',
        !!adviceEl && (adviceEl.getAttribute('class') || '').indexOf('hidden') < 0);
  const sellMarker = doc.querySelector('#chartSvg rect[data-marker]');
  check('卖出点以菱形标记绘制', !!sellMarker);

  console.log('\n【2b】买卖点标签布局（不遮挡曲线/标记）');

  {
    // 切到近3月：示例数据的 4 笔买卖都落在近 90 天，区间内标记分散、便于检验避让
    const r90 = doc.querySelector('.range-btn[data-range="90"]');
    if (r90) {
      r90.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(200);
    }
    const curve = doc.querySelector('#chartSvg path[stroke="#4f8cff"]');
    const dAttr = curve ? curve.getAttribute('d') || '' : '';
    const nums = dAttr.match(/-?\d+(?:\.\d+)?/g);
    check('净值曲线可解析（标签避让检查前置）', !!nums && nums.length >= 4, 'n=' + (nums ? nums.length : 0));
    if (nums && nums.length >= 4) {
      const cPts = [];
      for (let i = 0; i + 1 < nums.length; i += 2) cPts.push({ x: nums[i], y: nums[i + 1] });
      const labelBoxes = Array.from(doc.querySelectorAll('#chartSvg g[pointer-events="none"] rect'))
        .map((r) => ({
          x: +r.getAttribute('x'), y: +r.getAttribute('y'),
          w: +r.getAttribute('width'), h: +r.getAttribute('height')
        }))
        .filter((b) => b.w >= 40 && b.h >= 20);
      check('标签框数量与买卖点一致',
            labelBoxes.length === doc.querySelectorAll('#chartSvg [data-marker]').length,
            'labels=' + labelBoxes.length + ' markers=' + doc.querySelectorAll('#chartSvg [data-marker]').length);
      const covered = cPts.filter((p) => labelBoxes.some(
        (b) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h));
      check('标签框不覆盖任何曲线采样点', covered.length === 0, 'covered=' + covered.length);
      // 标签框互不重叠
      let overlapped = 0;
      for (let i = 0; i < labelBoxes.length; i++) {
        for (let j = i + 1; j < labelBoxes.length; j++) {
          const a = labelBoxes[i], b = labelBoxes[j];
          if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) overlapped++;
        }
      }
      check('标签框之间互不重叠', overlapped === 0, 'overlapped=' + overlapped);
      // 标签框不压标记点（点在框外）
      const markerEls = Array.from(doc.querySelectorAll('#chartSvg [data-marker]'));
      const pts2 = markerEls.map((m) => ({
        x: +(m.tagName === 'rect' ? +m.getAttribute('x') + 5.5 : m.getAttribute('cx')),
        y: +(m.tagName === 'rect' ? +m.getAttribute('y') + 5.5 : m.getAttribute('cy'))
      }));
      const onLabel = pts2.filter((p) => labelBoxes.some(
        (b) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h));
      check('标签框不压买卖点标记', onLabel.length === 0, 'onLabel=' + onLabel.length);
      // 恢复全部区间
      const rAll = doc.querySelector('.range-btn[data-range="all"]');
      if (rAll) {
        rAll.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(150);
      }
    }
  }

  console.log('\n【3】数据概览');

  const statCards = doc.querySelectorAll('#statGrid .stat');
  check('概览卡片 4 张（新增较前次买入 / 前次卖出）', statCards.length === 4, 'cards=' + statCards.length);
  if (statCards.length === 4) {
    const vals = [];
    statCards.forEach((c) => vals.push(c.textContent.replace(/\s+/g, ' ').trim()));
    console.log('     ' + vals.join('\n     '));
    check('无持有市值卡片', vals.join(' ').indexOf('持有市值') < 0);
    check('投入本金已计算（含 ¥）', /¥[\d,]+/.test(vals[1]));
    check('第三张为「相较于前次买入」且显示百分比', /相较于前次买入/.test(vals[2]) && /[-+]?\d+(\.\d+)?%/.test(vals[2]), vals[2]);
    check('第四张为「相较于前次卖出」且显示百分比', /相较于前次卖出/.test(vals[3]) && /[-+]?\d+(\.\d+)?%/.test(vals[3]), vals[3]);
    check('概览不再显示总体浮动盈亏', vals.join(' ').indexOf('浮动盈亏') < 0);
    check('概览不显示金额（无 ¥ 的涨跌幅卡）', vals[2].indexOf('¥') < 0 && vals[3].indexOf('¥') < 0);
  }

  console.log('\n【4】运行时错误');

  const realErrors = errors.filter((e) =>
    !/Not implemented|Could not parse CSS|css parsing/i.test(e));
  check('无 JS 运行时异常', realErrors.length === 0,
        realErrors.length ? realErrors.slice(0, 3).join(' || ') : '');

  console.log('\n【5】交互：切换区间');

  const rangeBtns = doc.querySelectorAll('#rangeGroup .range-btn');
  check('区间按钮 8 个（近1月~近10年+全部，均线模式按钮不计入）', rangeBtns.length === 8, 'btns=' + rangeBtns.length);

  const btn90 = doc.querySelector('.range-btn[data-range="90"]');
  if (btn90) {
    btn90.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(120);
    check('切换近3月后按钮 active 状态正确',
          (btn90.getAttribute('class') || '').indexOf('active') >= 0, btn90.getAttribute('class'));
    const markers90 = doc.querySelectorAll('#chartSvg [data-marker]');
    console.log('     近3月标记数:', markers90.length, '（全周期:', markers.length, '）');
    check('切换区间后图表重新渲染未报错',
          doc.querySelectorAll('#chartSvg path').length >= 2);
  }

  console.log('\n【6】交互：添加买入记录');

  const before = doc.querySelectorAll('#recBody tr').length;
  const dateInput = doc.getElementById('recDate');
  const amountInput = doc.getElementById('recAmount');
  const noteInput = doc.getElementById('recNote');
  const addBtn = doc.getElementById('btnAddRec');

  if (dateInput && amountInput && addBtn) {
    dateInput.value = '2026-06-15';
    amountInput.value = '1500';
    noteInput.value = '运行时测试';
    addBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);

    const after = doc.querySelectorAll('#recBody tr').length;
    check('添加记录后表格行数 +1', after === before + 1, 'before=' + before + ' after=' + after);
    check('新记录已持久化到存储',
          storeRef.data && storeRef.data.records.some((r) => r.note === '运行时测试'));

    // 表格按日期倒序，新记录（2026-06-15）应在 09-02 那笔之后，逐行查找
    let allRowsText = '';
    doc.querySelectorAll('#recBody tr').forEach((tr) => { allRowsText += tr.textContent + '\n'; });
    check('新记录行存在于表格中', allRowsText.indexOf('运行时测试') >= 0,
          'rows=' + after);
    check('新记录行包含日期', allRowsText.indexOf('2026-06-15') >= 0);
    check('新记录行包含金额', /1,?500/.test(allRowsText));
    check('新记录行带买入类型徽章', allRowsText.indexOf('买入') >= 0);
    check('新记录行含涨跌幅标注', /[-+]?\d+(\.\d+)?%/.test(allRowsText) || /基准/.test(allRowsText));

    // 倒序校验：第一行应为全部记录中日期最大那条
    const firstRow = doc.querySelector('#recBody tr');
    const firstDate = firstRow ? (firstRow.querySelector('td') || {}).textContent : '';
    const allDates = Array.from(doc.querySelectorAll('#recBody tr td:first-child'))
      .map((td) => String(td.textContent).trim()).filter(Boolean).sort();
    const maxDate = allDates.length ? allDates[allDates.length - 1] : '';
    check('表格倒序（首行为最新日期）', String(firstDate).trim() === maxDate && !!maxDate,
          'firstDate=' + firstDate + ' max=' + maxDate);
  } else {
    check('表单元素齐全', false, 'missing inputs');
  }

  console.log('\n【7】交互：切换基金（不同基金记录隔离）');

  const fundInput = doc.getElementById('fundInput');
  const loadBtn = doc.getElementById('btnLoadFund');
  if (fundInput && loadBtn) {
    // 模拟加载同一只基金（接口固定返回 110022）
    fundInput.value = '110022';
    loadBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(500);
    check('重新加载基金未报错',
          doc.querySelectorAll('#chartSvg path').length >= 2);
    check('重新加载后仍无 JS 异常',
          errors.filter((e) => !/Not implemented|Could not parse CSS/i.test(e)).length === 0);
  }

  console.log('\n【7b】批量管理');

  const btnBatchMode = doc.getElementById('btnBatchMode');
  check('批量管理按钮存在', !!btnBatchMode);
  if (btnBatchMode) {
    btnBatchMode.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(150);

    check('批量面板显示', (doc.getElementById('batchPane').getAttribute('class') || '').indexOf('hidden') < 0);
    check('普通表格隐藏', (doc.getElementById('recTableWrap').getAttribute('class') || '').indexOf('hidden') >= 0);
    check('录入表单隐藏', (doc.getElementById('recFormRow').getAttribute('class') || '').indexOf('hidden') >= 0);

    const totalRecs = storeRef.data.records.length;
    const batchRows = doc.querySelectorAll('#batchBody tr');
    check('批量表格列出全部基金记录', batchRows.length === totalRecs,
          'rows=' + batchRows.length + ' records=' + totalRecs);
    const bRow0 = batchRows[0];
    check('批量表格行含类型徽章', !!bRow0 && /买入|卖出/.test(bRow0.textContent),
          bRow0 ? bRow0.textContent.slice(0, 60) : 'null');

    const cb = batchRows[0] ? batchRows[0].querySelector('input[type="checkbox"]') : null;
    check('复选框存在', !!cb);
    if (cb) {
      cb.checked = true;
      cb.dispatchEvent(new window.Event('change', { bubbles: true }));
      await wait(80);
      check('勾选后计数为 1', doc.getElementById('batchCount').textContent === '1',
            doc.getElementById('batchCount').textContent);
      check('批量操作按钮激活', doc.getElementById('btnBatchDel').disabled === false);
    }

    const filter = doc.getElementById('batchFilter');
    check('筛选下拉含全部基金选项', filter && filter.options.length >= 2,
          filter ? 'options=' + filter.options.length : 'null');

    doc.getElementById('btnBatchAll').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(80);
    check('全选后计数=总记录数',
          parseInt(doc.getElementById('batchCount').textContent, 10) === totalRecs,
          doc.getElementById('batchCount').textContent);

    doc.getElementById('btnBatchNone').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(80);
    check('清除选择后计数为 0', doc.getElementById('batchCount').textContent === '0');
    check('无选择时批量按钮禁用', doc.getElementById('btnBatchDel').disabled === true);

    btnBatchMode.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(120);
    check('退出批量后普通表格恢复', (doc.getElementById('recTableWrap').getAttribute('class') || '').indexOf('hidden') < 0);
    check('退出批量后录入表单恢复', (doc.getElementById('recFormRow').getAttribute('class') || '').indexOf('hidden') < 0);
  }

  console.log('\n【7c】批量新增（多基金批量买入/卖出）');

  const btnBulkMode = doc.getElementById('btnBulkMode');
  check('批量新增按钮存在', !!btnBulkMode);
  if (btnBulkMode) {
    btnBulkMode.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(150);
    check('批量新增面板显示', (doc.getElementById('bulkPane').getAttribute('class') || '').indexOf('hidden') < 0);
    check('普通表格隐藏', (doc.getElementById('recTableWrap').getAttribute('class') || '').indexOf('hidden') >= 0);

    let fundCbs = doc.querySelectorAll('#bulkFundChecks input[type="checkbox"]');
    const bulkSel = fundCbs.length;
    check('基金勾选列表已渲染', bulkSel >= 1, 'n=' + bulkSel);

    const beforeBulkBuy = storeRef.data.records.length;
    fundCbs.forEach((cb) => { cb.checked = true; cb.dispatchEvent(new window.Event('change', { bubbles: true })); });
    await wait(80);
    check('已选计数=基金数', doc.getElementById('bulkCount').textContent === String(bulkSel),
          doc.getElementById('bulkCount').textContent);

    doc.getElementById('bulkDate').value = '2026-06-20';
    doc.getElementById('bulkAmount').value = '200';
    doc.getElementById('btnBulkSubmit').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(350);
    check('批量买入：记录数 +基金数',
          storeRef.data.records.length === beforeBulkBuy + bulkSel,
          'before=' + beforeBulkBuy + ' after=' + storeRef.data.records.length);
    const addedBuy = storeRef.data.records.filter((r) => r.date === '2026-06-20' && r.amount === 200);
    check('批量买入：新记录类型/金额正确',
          addedBuy.length === bulkSel && addedBuy.every((r) => r.type === 'buy'));

    // 切换为批量卖出再提交一次
    fundCbs = doc.querySelectorAll('#bulkFundChecks input[type="checkbox"]');
    fundCbs.forEach((cb) => { cb.checked = true; cb.dispatchEvent(new window.Event('change', { bubbles: true })); });
    const sellSegBtn = doc.querySelector('#bulkTypeSeg .seg-btn[data-type="sell"]');
    sellSegBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(60);
    check('切换到批量卖出态', sellSegBtn.classList.contains('active'));
    doc.getElementById('bulkDate').value = '2026-06-21';
    doc.getElementById('bulkAmount').value = '100';
    doc.getElementById('btnBulkSubmit').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(350);
    const addedSell = storeRef.data.records.filter((r) => r.date === '2026-06-21' && r.amount === 100);
    check('批量卖出：新记录类型/金额正确',
          addedSell.length === bulkSel && addedSell.every((r) => r.type === 'sell'),
          'sellAdded=' + addedSell.length);

    btnBulkMode.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(120);
    check('退出批量新增后普通表格恢复', (doc.getElementById('recTableWrap').getAttribute('class') || '').indexOf('hidden') < 0);
  }

  console.log('\n【8】内存与性能');

  check('净值点数在合理范围（<1500）', DEMO_POINTS.length < 1500, 'points=' + DEMO_POINTS.length);
  const svgLen = chartSvg ? chartSvg.innerHTML.length : 0;
  check('SVG 体积合理（<400KB）', svgLen < 400000, 'svgLen=' + svgLen);

  console.log('\n【9】批量删除全流程');

  const delModeBtn = doc.getElementById('btnBatchMode');
  const before9 = storeRef.data.records.length;
  delModeBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(150);
  const rows9 = doc.querySelectorAll('#batchBody tr');
  const cb9 = rows9[0] ? rows9[0].querySelector('input[type="checkbox"]') : null;
  check('批量模式可再进入且有待删记录', !!cb9);
  if (cb9) {
    cb9.checked = true;
    cb9.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(80);
    doc.getElementById('btnBatchDel').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(120);
    check('删除前弹出二次确认',
          (doc.getElementById('modalLayer').getAttribute('class') || '').indexOf('show') >= 0);
    doc.getElementById('modalConfirm').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(350);
    check('确认后记录数 -1', storeRef.data.records.length === before9 - 1,
          'before=' + before9 + ' after=' + storeRef.data.records.length);
    check('批量表格行数同步', doc.querySelectorAll('#batchBody tr').length === before9 - 1);
    check('删除后计数归零', doc.getElementById('batchCount').textContent === '0');
  }
  delModeBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(120);

  console.log('\n【10】今日待办：忽略 / 全部忽略 / 恢复');

  {
    const zone = doc.getElementById('todayZone');
    const dismissBtns = () => Array.from(zone.querySelectorAll('.tip-x[data-today-dismiss]'));
    const tipCount = () => zone.querySelectorAll('.tip').length;

    // 保证 ≥3 只基金 → ≥3 条「净值未更新」提醒，覆盖「单条忽略」与「全部忽略」两条路径
    const extraCodes = ['110026', '519066', '161725'];
    let guard = 0;
    while (doc.querySelectorAll('#fundBody tr').length < 3 && guard < extraCodes.length) {
      const fi = doc.getElementById('fundInput'), lb = doc.getElementById('btnLoadFund');
      fi.value = extraCodes[guard++];
      lb.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(500);
    }
    check('基金数量足够（≥3 只）', doc.querySelectorAll('#fundBody tr').length >= 3,
          'funds=' + doc.querySelectorAll('#fundBody tr').length);

    // 模拟数据最新净值为 2026-09-11，运行日已超过 3 天 → 必出现过期提醒
    check('过期提醒渲染出忽略按钮', dismissBtns().length >= 3, 'x=' + dismissBtns().length);

    const firstBtn = dismissBtns()[0];
    const firstKey = firstBtn ? firstBtn.getAttribute('data-today-dismiss') : null;
    const firstSig = firstBtn ? firstBtn.getAttribute('data-sig') : null;
    check('忽略按钮带稳定标识与情境指纹（指纹 = 最新净值日期）',
          /^stale:\d{6}$/.test(String(firstKey)) && !!firstSig, firstKey + ' / ' + firstSig);

    if (firstBtn) {
      const tipBefore = tipCount();
      firstBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(300);
      check('点击 × 后该条提醒从页面消失', tipCount() === tipBefore - 1, tipBefore + ' → ' + tipCount());
      check('被忽略的条目不再渲染',
            !zone.querySelector('.tip-x[data-today-dismiss="' + firstKey + '"]'));
      check('忽略记录已写入服务端记录文件',
            !!(storeRef.data && storeRef.data.dismissedTodos &&
               storeRef.data.dismissedTodos[firstKey] === firstSig),
            storeRef.data ? JSON.stringify(storeRef.data.dismissedTodos) : 'no store');
      check('忽略后提示区给出恢复入口', !!zone.querySelector('[data-today-restore]'));
    }

    const allBtn = zone.querySelector('.todo-head [data-today-dismiss="all"]');
    check('剩余两条以上时出现「全部忽略」', dismissBtns().length >= 2 && !!allBtn,
          'rest=' + dismissBtns().length);

    if (allBtn) {
      allBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(300);
      check('全部忽略后不再有可忽略项', dismissBtns().length === 0, 'x=' + dismissBtns().length);
      check('全部忽略后提示区显示占位说明（不空白）',
            /已忽略/.test(zone.textContent) && zone.innerHTML.trim().length > 0,
            zone.textContent.trim().slice(0, 40));
      check('全部忽略已持久化',
            Object.keys(storeRef.data.dismissedTodos || {}).length >= 2,
            JSON.stringify(storeRef.data.dismissedTodos));
    }

    const restoreBtn = zone.querySelector('[data-today-restore]');
    check('忽略后存在恢复按钮', !!restoreBtn);
    if (restoreBtn) {
      restoreBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(300);
      check('恢复后提醒重新显示', dismissBtns().length >= 1, 'x=' + dismissBtns().length);
      check('恢复后消除记录清空', Object.keys(storeRef.data.dismissedTodos || {}).length === 0,
            JSON.stringify(storeRef.data.dismissedTodos));
      check('忽略/恢复流程无 JS 异常',
            errors.filter((e) => !/Not implemented|Could not parse CSS/i.test(e)).length === 0);
    }
  }

  console.log('\n【11】我的基金：自定义类别（拖拽归类）+ 批量管理');

  {
    // 只取基金行；分组标题行 / 空组占位行不算
    const fundRowsOf = () => Array.from(doc.querySelectorAll('#fundBody tr[data-code]'));
    const rowCat = (c) => {
      const tr = doc.querySelector('#fundBody tr[data-code="' + c + '"]');
      return tr ? tr.getAttribute('data-cat') : null;
    };
    const readGroups = () => {
      const out = [];
      let cur = null;
      for (const tr of Array.from(doc.querySelectorAll('#fundBody tr'))) {
        const cls = tr.getAttribute('class') || '';
        if (cls.indexOf('cat-row') >= 0) {
          cur = { id: tr.getAttribute('data-cat'), text: tr.textContent.trim(), codes: [] };
          out.push(cur);
        } else if (tr.getAttribute('data-code') && cur) {
          cur.codes.push(tr.getAttribute('data-code'));
        }
      }
      return out;
    };
    const allCodes = fundRowsOf().map((tr) => tr.getAttribute('data-code'));

    check('分类前为平铺表格：无分组标题行（老行为零回归）',
          readGroups().length === 0 && allCodes.length >= 2,
          'groups=' + readGroups().length + ' funds=' + allCodes.length);

    /* ---- 新建类别 ---- */
    const newCatBtn = doc.getElementById('btnFundCatNew');
    check('卡片头部有「新建类别」按钮', !!newCatBtn);

    async function createCat(name) {
      newCatBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(80);
      doc.getElementById('modalInput').value = name;
      doc.getElementById('modalConfirm').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(250);
    }
    await createCat('宽基');
    await createCat('行业');

    const cats = (storeRef.data && storeRef.data.categories) || [];
    check('新建类别已落库（2 个，顺序与名称保持）',
          cats.length === 2 && cats[0].name === '宽基' && cats[1].name === '行业',
          JSON.stringify(cats));
    const catWide = cats[0] && cats[0].id;
    const catInd = cats[1] && cats[1].id;

    let gs = readGroups();
    check('表格切为分组视图：自定义类别在前、「未分类」恒排最后',
          gs.length === 3 && gs[0].id === catWide && gs[1].id === catInd && gs[2].id === '',
          JSON.stringify(gs.map((g) => g.id)));
    check('分组标题行显示类别名与基金数量',
          gs[0].text.indexOf('宽基') >= 0 && /\d+\s*只/.test(gs[0].text), gs[0].text);
    check('尚未归类时全部基金落在「未分类」',
          gs[2].codes.length === allCodes.length, 'n=' + gs[2].codes.length);
    check('空类别给出可拖入的占位行',
          !!doc.querySelector('#fundBody tr.cat-empty') &&
          /拖到这里/.test(doc.querySelector('#fundBody tr.cat-empty').textContent));

    /* ---- 拖拽归类 1：拖到类别标题行 ---- */
    const dragCode = allCodes[0];
    const fundRow = doc.querySelector('#fundBody tr[data-code="' + dragCode + '"]');
    check('分组视图下基金行仍可拖拽', fundRow.getAttribute('draggable') === 'true');

    fundRow.dispatchEvent(new window.Event('dragstart', { bubbles: true }));
    check('dragstart 后行进入 dragging 态',
          (fundRow.getAttribute('class') || '').indexOf('dragging') >= 0);

    const catTr = doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"]');
    catTr.dispatchEvent(new window.MouseEvent('dragover', { bubbles: true }));
    check('悬停在类别标题行上时该行高亮（is-drop）',
          (catTr.getAttribute('class') || '').indexOf('is-drop') >= 0, catTr.getAttribute('class'));

    catTr.dispatchEvent(new window.MouseEvent('drop', { bubbles: true }));
    await wait(300);

    gs = readGroups();
    check('拖到标题行后该基金进入「宽基」分组',
          gs[0].codes.indexOf(dragCode) >= 0,
          JSON.stringify(gs.map((g) => g.id + ':' + g.codes.join('/'))));
    check('基金行带上所属类别标记（data-cat）', rowCat(dragCode) === catWide, String(rowCat(dragCode)));
    check('归类已随记录持久化（records.json 的 fundCat）',
          !!(storeRef.data.fundCat && storeRef.data.fundCat[dragCode] === catWide),
          JSON.stringify(storeRef.data.fundCat));
    check('未分类组相应少一只',
          gs[2].codes.length === allCodes.length - 1, 'n=' + gs[2].codes.length);
    check('拖拽结束后高亮态已清理',
          (catTr.getAttribute('class') || '').indexOf('is-drop') < 0);

    /* ---- 拖拽归类 2：拖到另一只基金行 → 跟随该行的类别 ---- */
    doc.querySelector('#fundBody tr[data-code="' + dragCode + '"]')
       .dispatchEvent(new window.Event('dragstart', { bubbles: true }));
    doc.querySelector('#fundBody tr[data-code="' + allCodes[1] + '"]')
       .dispatchEvent(new window.MouseEvent('drop', { bubbles: true, clientY: 999 }));
    await wait(300);
    check('拖到基金行 → 跟随该行所在类别（此处回到未分类）',
          rowCat(dragCode) === rowCat(allCodes[1]) && rowCat(dragCode) === '',
          'drag=' + rowCat(dragCode) + ' target=' + rowCat(allCodes[1]));

    /* ---- 批量管理 ---- */
    const batchBtn = doc.getElementById('btnFundBatchMode');
    const batchBar = doc.getElementById('fundBatchBar');
    check('卡片头部有「批量管理」按钮', !!batchBtn);
    check('批量工具条默认隐藏', batchBar.classList.contains('hidden'));

    batchBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);

    check('进入批量模式：工具条显示、按钮文案切成「退出批量」',
          !batchBar.classList.contains('hidden') &&
          doc.getElementById('fundBatchModeLabel').textContent === '退出批量',
          doc.getElementById('fundBatchModeLabel').textContent);
    check('批量模式下拖拽列换成勾选列（拖拽手柄消失）',
          doc.querySelectorAll('#fundBody tr[data-code] td.pick-col input[data-fpick]').length === allCodes.length &&
          doc.querySelectorAll('#fundBody .drag-handle').length === 0);
    check('批量模式下基金行不可拖拽（勾选优先）',
          fundRowsOf().every((tr) => tr.getAttribute('draggable') !== 'true'));

    const catSel = doc.getElementById('fundBatchCat');
    check('归入下拉含全部类别 + 未分类（未分类即移出）',
          catSel.options.length === 3 && catSel.options[2].value === '',
          Array.from(catSel.options).map((o) => o.value).join(','));

    doc.getElementById('btnFundPickAll').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
    check('全选：已选数量 = 基金总数',
          doc.getElementById('fundBatchCount').textContent === String(allCodes.length),
          doc.getElementById('fundBatchCount').textContent);
    check('全选：所有勾选框已勾上',
          Array.from(doc.querySelectorAll('#fundBody input[data-fpick]')).every((c) => c.checked));
    check('有选中项时批量按钮可用',
          doc.getElementById('btnFundBatchApply').disabled === false &&
          doc.getElementById('btnFundBatchOut').disabled === false);

    catSel.value = catInd;
    doc.getElementById('btnFundBatchApply').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    gs = readGroups();
    check('批量归入：所选基金全部进入「行业」分组',
          gs[1].codes.length === allCodes.length && gs[0].codes.length === 0 && gs[2].codes.length === 0,
          JSON.stringify(gs.map((g) => g.id + ':' + g.codes.length)));
    check('批量归入已持久化',
          allCodes.every((c) => storeRef.data.fundCat[c] === catInd),
          JSON.stringify(storeRef.data.fundCat));
    check('批量归入后仍停留在批量模式（可继续下一步）', !batchBar.classList.contains('hidden'));

    doc.getElementById('btnFundBatchOut').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    gs = readGroups();
    check('批量移出：所选基金全部回到「未分类」',
          gs[2].codes.length === allCodes.length && gs[1].codes.length === 0,
          JSON.stringify(gs.map((g) => g.id + ':' + g.codes.length)));
    check('批量移出后映射被清空（不残留悬空映射）',
          allCodes.every((c) => storeRef.data.fundCat[c] === undefined),
          JSON.stringify(storeRef.data.fundCat));

    doc.getElementById('btnFundPickNone').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
    check('清除：已选归零且批量按钮禁用',
          doc.getElementById('fundBatchCount').textContent === '0' &&
          doc.getElementById('btnFundBatchApply').disabled === true);

    doc.getElementById('btnFundBatchExit').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
    check('退出批量：工具条隐藏、勾选列消失、行恢复可拖拽',
          batchBar.classList.contains('hidden') &&
          doc.querySelectorAll('#fundBody td.pick-col').length === 0 &&
          doc.querySelectorAll('#fundBody .drag-handle').length >= 1 &&
          fundRowsOf().every((tr) => tr.getAttribute('draggable') === 'true'));

    /* ---- 类别改名 ---- */
    doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"] button[data-act="cat-rename"]')
       .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(80);
    check('改名弹窗带入当前名称', doc.getElementById('modalInput').value === '宽基',
          doc.getElementById('modalInput').value);
    doc.getElementById('modalInput').value = '宽基指数';
    doc.getElementById('modalConfirm').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(250);
    check('类别改名生效并持久化',
          storeRef.data.categories[0].name === '宽基指数' &&
          /宽基指数/.test(doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"]').textContent),
          storeRef.data.categories[0].name);

    /* ---- 删除类别：只解绑，不删基金与记录 ---- */
    const recCountBefore = storeRef.data.records.length;
    doc.querySelector('#fundBody tr[data-code="' + dragCode + '"]')
       .dispatchEvent(new window.Event('dragstart', { bubbles: true }));
    doc.querySelector('#fundBody tr.cat-row[data-cat="' + catInd + '"]')
       .dispatchEvent(new window.MouseEvent('drop', { bubbles: true }));
    await wait(300);
    check('删除前该基金已在「行业」下', storeRef.data.fundCat[dragCode] === catInd,
          JSON.stringify(storeRef.data.fundCat));

    doc.querySelector('#fundBody tr.cat-row[data-cat="' + catInd + '"] button[data-act="cat-del"]')
       .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(80);
    check('删除类别需二次确认（先弹确认框）',
          doc.getElementById('modalLayer').classList.contains('show'));
    doc.getElementById('modalConfirm').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);

    gs = readGroups();
    check('删除类别后该分组消失，其中基金回落「未分类」',
          !doc.querySelector('#fundBody tr.cat-row[data-cat="' + catInd + '"]') &&
          gs.length === 2 && gs[1].id === '' && gs[1].codes.indexOf(dragCode) >= 0,
          JSON.stringify(gs.map((g) => g.id + ':' + g.codes.join('/'))));
    check('删除类别只解绑：买卖记录条数不变',
          storeRef.data.records.length === recCountBefore, 'n=' + storeRef.data.records.length);
    check('删除类别后指向它的映射被清除',
          storeRef.data.fundCat[dragCode] === undefined &&
          !JSON.stringify(storeRef.data.fundCat).includes(catInd),
          JSON.stringify(storeRef.data.fundCat));

    /* ---- 单个类别展开 / 收起 ---- */
    const wideRow = () => doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"]');
    const fundRowCount = () => doc.querySelectorAll('#fundBody tr[data-code]').length;

    doc.querySelector('#fundBody tr[data-code="' + dragCode + '"]')
       .dispatchEvent(new window.Event('dragstart', { bubbles: true }));
    wideRow().dispatchEvent(new window.MouseEvent('drop', { bubbles: true }));
    await wait(300);
    check('准备态：该基金已在「宽基指数」组内', rowCat(dragCode) === catWide, String(rowCat(dragCode)));
    check('展开态：全部基金行都可见', fundRowCount() === allCodes.length, 'rows=' + fundRowCount());

    wideRow().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    check('点击标题行收起该分组：组内基金行不再渲染（标题行仍在）',
          !!wideRow() && wideRow().getAttribute('data-collapsed') === '1' &&
          fundRowCount() === allCodes.length - 1,
          'collapsed=' + wideRow().getAttribute('data-collapsed') + ' rows=' + fundRowCount());
    check('收起后标题行仍显示数量与收起箭头',
          /\d+\s*只/.test(wideRow().textContent) &&
          !!wideRow().querySelector('.cat-caret.is-collapsed') && !!wideRow().querySelector('.cat-dot'),
          wideRow().textContent.trim());
    check('收起状态已持久化（records.json 的 catCollapsed）',
          !!(storeRef.data.catCollapsed && storeRef.data.catCollapsed[catWide] === true),
          JSON.stringify(storeRef.data.catCollapsed));
    check('收起的分组不再渲染空组占位行',
          !doc.querySelector('#fundBody tr.cat-empty[data-cat="' + catWide + '"]'));

    wideRow().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    check('再点一次展开：组内基金行回来、收起记录被清掉',
          wideRow().getAttribute('data-collapsed') === '0' &&
          fundRowCount() === allCodes.length &&
          !storeRef.data.catCollapsed[catWide],
          'rows=' + fundRowCount() + ' collapsed=' + JSON.stringify(storeRef.data.catCollapsed));

    /* ---- 全部收起 / 全部展开 ---- */
    const allBtn = doc.getElementById('btnFundCatToggleAll');
    const allLabel = doc.getElementById('fundCatToggleAllLabel');
    check('有类别时「全部收起」按钮可见且文案正确',
          !allBtn.classList.contains('hidden') && allLabel.textContent === '全部收起',
          allLabel.textContent);

    allBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    const catRowEls = Array.from(doc.querySelectorAll('#fundBody tr.cat-row'));
    check('全部收起：基金行全部隐藏，只剩分组标题行',
          fundRowCount() === 0 && catRowEls.length === 2 &&
          catRowEls.every((t) => t.getAttribute('data-collapsed') === '1'),
          'rows=' + fundRowCount() + ' catRows=' + catRowEls.length);
    check('「全部收起」包含未分类组（空串键）',
          storeRef.data.catCollapsed[''] === true && storeRef.data.catCollapsed[catWide] === true,
          JSON.stringify(storeRef.data.catCollapsed));
    check('全部收起后按钮文案切成「全部展开」', allLabel.textContent === '全部展开', allLabel.textContent);

    allBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    check('全部展开：基金行全部回来、收起记录清空',
          fundRowCount() === allCodes.length &&
          Object.keys(storeRef.data.catCollapsed || {}).length === 0,
          'rows=' + fundRowCount() + ' collapsed=' + JSON.stringify(storeRef.data.catCollapsed));
    check('全部展开后按钮文案回到「全部收起」', allLabel.textContent === '全部收起', allLabel.textContent);

    /* ---- 拖进收起的组 → 自动展开 ---- */
    wideRow().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    check('准备态：宽基指数已收起', wideRow().getAttribute('data-collapsed') === '1');
    doc.querySelector('#fundBody tr[data-code="' + allCodes[1] + '"]')
       .dispatchEvent(new window.Event('dragstart', { bubbles: true }));
    wideRow().dispatchEvent(new window.MouseEvent('drop', { bubbles: true }));
    await wait(300);
    check('拖进收起的组后自动展开，落点结果可见',
          wideRow().getAttribute('data-collapsed') === '0' && rowCat(allCodes[1]) === catWide,
          'collapsed=' + wideRow().getAttribute('data-collapsed') + ' cat=' + rowCat(allCodes[1]));

    /* ---- 批量归入收起的组 → 自动展开 ---- */
    batchBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
    doc.getElementById('btnFundPickAll').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
    doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"]')
       .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    check('准备态：批量模式下也能收起分组',
          doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"]').getAttribute('data-collapsed') === '1');
    doc.getElementById('fundBatchCat').value = catWide;
    doc.getElementById('btnFundBatchApply').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    check('批量归入收起的组后自动展开',
          doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"]').getAttribute('data-collapsed') === '0' &&
          storeRef.data.catCollapsed[catWide] === undefined,
          JSON.stringify(storeRef.data.catCollapsed));
    check('批量归入后所有基金都在「宽基指数」下',
          allCodes.every((c) => rowCat(c) === catWide),
          JSON.stringify(allCodes.map(rowCat)));

    doc.getElementById('btnFundBatchExit').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);

    /* ---- 删光所有类别：回到平铺视图，收起状态一并清空 ---- */
    doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"]')
       .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);
    check('准备态：最后一个类别已被收起',
          storeRef.data.catCollapsed[catWide] === true,
          JSON.stringify(storeRef.data.catCollapsed));

    doc.querySelector('#fundBody tr.cat-row[data-cat="' + catWide + '"] button[data-act="cat-del"]')
       .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(80);
    doc.getElementById('modalConfirm').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(300);

    check('删光所有类别后回到平铺表格（不再有分组标题行）',
          doc.querySelectorAll('#fundBody tr.cat-row').length === 0 &&
          doc.querySelectorAll('#fundBody tr.cat-empty').length === 0,
          'catRows=' + doc.querySelectorAll('#fundBody tr.cat-row').length);
    check('删光所有类别后基金行全部回来', fundRowCount() === allCodes.length, 'rows=' + fundRowCount());
    check('删光所有类别后收起状态被清空（不残留未分类组的收起标记）',
          Object.keys(storeRef.data.catCollapsed || {}).length === 0,
          JSON.stringify(storeRef.data.catCollapsed));
    check('删光所有类别后「全部收起」按钮隐藏',
          doc.getElementById('btnFundCatToggleAll').classList.contains('hidden'));

    check('展开收起流程无 JS 异常',
          errors.filter((e) => !/Not implemented|Could not parse CSS/i.test(e)).length === 0);

    check('分类与批量归类流程无 JS 异常',
          errors.filter((e) => !/Not implemented|Could not parse CSS/i.test(e)).length === 0);
  }

  /* ---- v2.17.1：建议买卖只保留买入 / 卖出（无「顾比观望」）；忽略 / 恢复用深跌基金 888881 ---- */
  {
    const pad2 = (n) => (n < 10 ? '0' + n : '' + n);
    const ds = (ts) => { const dd = new Date(ts); return dd.getFullYear() + '-' + pad2(dd.getMonth() + 1) + '-' + pad2(dd.getDate()); };
    // 若前面的用例把批量模式留在开启状态，先退出（表单才会显示）
    ['btnBatchMode', 'btnBulkMode'].forEach((id) => {
      const b = doc.getElementById(id);
      if (b && /退出|完成/.test(b.textContent)) b.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });

    const fi = doc.getElementById('fundInput'), lb = doc.getElementById('btnLoadFund');
    fi.value = '888881';
    lb.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(700);
    check('深跌测试基金已加载为当前基金', doc.getElementById('metaCode').textContent === '888881',
          doc.getElementById('metaCode').textContent);

    // 添加一笔 300 天前的买入记录（早于本轮 200 天前的回撤起点 → 本轮回撤期间仍无买入）
    doc.getElementById('recDate').value = ds(DEEP_PTS[0].ts);
    doc.getElementById('recAmount').value = '1000';
    doc.getElementById('btnAddRec').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(500);

    const rowOf = () => doc.querySelector('#fundBody tr[data-code="888881"]');
    const sigCell = rowOf() ? rowOf().querySelector('[data-label="建议买卖"]') : null;
    const sigText = sigCell ? sigCell.textContent : '';
    check('深跌基金命中「买入·回撤1/3」（当前回撤 33.3% ≥ 33.3% 的 1/3，回撤起点前有买入不抑制）',
          sigText.indexOf('买入') >= 0 && sigText.indexOf('回撤1/3') >= 0, sigText.slice(0, 80));
    check('深跌基金同时命中「买入·较上次买入」（较上次买入 -20% ≥ 33.3% 的 1/6）',
          sigText.indexOf('较上次买入') >= 0, sigText.slice(0, 80));
    check('无「顾比观望」信号（3 个净值点、历史不足 → 无顾比提示）',
          doc.getElementById('fundBody').textContent.indexOf('顾比观望') < 0 &&
          sigText.indexOf('顾比') < 0, sigText.slice(0, 80));
    check('该行「最大回撤」与「当前回撤」均为 -33.33%',
          !!rowOf() && rowOf().querySelector('[data-label="最大回撤"]').textContent.indexOf('-33.33%') >= 0 &&
          rowOf().querySelector('[data-label="当前回撤"]').textContent.indexOf('-33.33%') >= 0,
          rowOf() ? rowOf().querySelector('[data-label="最大回撤"]').textContent.trim() : 'no row');

    const chip = rowOf() ? rowOf().querySelector('.sig .sig-x[data-act="sig-dismiss"]') : null;
    check('存在可忽略的信号（× 按钮）', !!chip);
    if (chip) {
      const key = chip.getAttribute('data-key');
      chip.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(450);
      check('点击 × 后写入 signalDismissed 并变为已忽略（可恢复）',
            !!(storeRef.data && storeRef.data.signalDismissed && storeRef.data.signalDismissed[key]) &&
            !!doc.querySelector('#fundBody tr[data-code="888881"] .sig.is-off .sig-x[data-act="sig-restore"]'),
            JSON.stringify(storeRef.data && storeRef.data.signalDismissed));
      const restore = doc.querySelector('#fundBody tr[data-code="888881"] .sig.is-off .sig-x[data-act="sig-restore"]');
      if (restore) {
        restore.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(450);
        check('点 ↺ 后恢复显示（忽略记录已清除）',
              !(storeRef.data.signalDismissed && storeRef.data.signalDismissed[key]),
              JSON.stringify(storeRef.data && storeRef.data.signalDismissed));
      }
    }

    // v2.19：在本轮回撤期间（200 天前峰值之后）新增买入 → 回撤1/3 不再提示
    doc.getElementById('recDate').value = ds(DEEP_PTS[2].ts);
    doc.getElementById('recAmount').value = '500';
    doc.getElementById('btnAddRec').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(500);
    const sigTextNow = rowOf() ? rowOf().querySelector('[data-label="建议买卖"]').textContent : '';
    check('回撤期间已有买入（新增买入晚于本轮峰值日）→ 「回撤1/3」不再提示',
          sigTextNow.indexOf('回撤1/3') < 0, sigTextNow.slice(0, 100));
  }

  /* ---- v2.19：上涨期间无卖出 + 当前上涨达最大涨幅 1/3 → 卖出；期间内卖出后不再提示 ---- */
  {
    const pad2 = (n) => (n < 10 ? '0' + n : '' + n);
    const ds = (ts) => { const dd = new Date(ts); return dd.getFullYear() + '-' + pad2(dd.getMonth() + 1) + '-' + pad2(dd.getDate()); };
    // 规则里的「当前回撤 / 当前上涨」按图表所选区间计算：前面的用例切到了近3月，这里切回「全部」
    const allRangeBtn = doc.querySelector('.range-btn[data-range="all"]');
    if (allRangeBtn) {
      allRangeBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(150);
    }
    const fi = doc.getElementById('fundInput'), lb = doc.getElementById('btnLoadFund');
    fi.value = '888882';
    lb.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(700);
    check('上涨测试基金已加载为当前基金', doc.getElementById('metaCode').textContent === '888882',
          doc.getElementById('metaCode').textContent);
    const rowOf = () => doc.querySelector('#fundBody tr[data-code="888882"]');
    const sigText = () => {
      const c = rowOf() ? rowOf().querySelector('[data-label="建议买卖"]') : null;
      return c ? c.textContent : '';
    };
    const s0 = sigText();
    check('本轮上涨期间无卖出 且 当前上涨 +95% ≥ 最大涨幅 100% 的 1/3 → 命中「卖出·上涨1/3」',
          s0.indexOf('卖出') >= 0 && s0.indexOf('上涨1/3') >= 0, s0.slice(0, 80));
    check('当前回撤 -2.5% 未达最大回撤 25% 的 1/3 → 不误报「回撤1/3」',
          s0.indexOf('回撤1/3') < 0, s0.slice(0, 80));

    // 在本轮上涨期间（低点 1.0 之后）加一笔卖出（50 天前，净值 1.5）
    const sellSeg = doc.querySelector('#recTypeSeg .seg-btn[data-type="sell"]');
    if (sellSeg) sellSeg.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    doc.getElementById('recDate').value = ds(RISE_PTS[4].ts);
    doc.getElementById('recAmount').value = '500';
    doc.getElementById('btnAddRec').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(500);
    const s1 = sigText();
    check('本轮上涨期间已有卖出 → 「上涨1/3」不再提示',
          s1.indexOf('上涨1/3') < 0, s1.slice(0, 100));
    check('较上次卖出上涨 +30% ≥ 最大涨幅 100% 的 1/6 → 命中「卖出·较上次卖出」',
          s1.indexOf('较上次卖出') >= 0, s1.slice(0, 100));
    const buySeg = doc.querySelector('#recTypeSeg .seg-btn[data-type="buy"]');
    if (buySeg) buySeg.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  }

  /* ---- v2.17.2：按基金名称自动匹配跟踪指数为「最大回撤」参照（沪深300ETF联接 → idx:000300） ---- */
  {
    const fi = doc.getElementById('fundInput'), lb = doc.getElementById('btnLoadFund');
    fi.value = '110020';
    lb.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(800);
    check('沪深300ETF联接基金已加载为当前基金', doc.getElementById('metaCode').textContent === '110020',
          doc.getElementById('metaCode').textContent);

    const rowOf = () => doc.querySelector('#fundBody tr[data-code="110020"]');
    const selOf = () => rowOf() ? rowOf().querySelector('select[data-mdd-code="110020"]') : null;
    check('未手动设置时自动选中跟踪指数 idx:000300（沪深300）',
          !!selOf() && selOf().value === 'idx:000300', selOf() ? selOf().value : 'missing');
    check('自动匹配的指数已自动拉取并显示（模拟指数 -25.00%）',
          !!rowOf() && rowOf().querySelector('[data-label="最大回撤"]').textContent.indexOf('-25.00%') >= 0,
          rowOf() ? rowOf().querySelector('[data-label="最大回撤"]').textContent.slice(0, 40) : 'no row');
    check('指数选项显示「名称（代码）」', !!selOf() &&
          selOf().querySelector('option[value="idx:000300"]').textContent.indexOf('沪深300（000300）') >= 0,
          selOf() ? selOf().querySelector('option[value="idx:000300"]').textContent : 'missing');

    // 下拉改选「自身」→ 显式覆盖自动匹配并落库
    selOf().value = 'self';
    selOf().dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(450);
    check('改选「自身」后显式落库 mddRefs=self（覆盖自动匹配）',
          !!(storeRef.data && storeRef.data.mddRefs && storeRef.data.mddRefs['110020'] === 'self') &&
          selOf().value === 'self', JSON.stringify(storeRef.data && storeRef.data.mddRefs));
    check('改选「自身」后显示该基金自身最大回撤（不再是 -25.00%）',
          rowOf() && rowOf().querySelector('[data-label="最大回撤"]').textContent.indexOf('-25.00%') < 0 &&
          /-\d+\.\d+%/.test(rowOf().querySelector('[data-label="最大回撤"]').textContent),
          rowOf() ? rowOf().querySelector('[data-label="最大回撤"]').textContent.slice(0, 40) : 'no row');
  }

  console.log('\n' + '='.repeat(58));
  console.log('  运行时验证：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  console.log('='.repeat(58) + '\n');

  window.close();
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('验证脚本异常:', e);
  process.exit(1);
});
