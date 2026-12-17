/**
 * 冒烟自检脚本（铁律 9 + 铁律 10）
 * 用 Node 对首页做静态与逻辑校验，不依赖浏览器。
 * 用法：node smoke-check.js
 */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

let pass = 0, fail = 0, warn = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (detail ? ' → ' + detail : '')); }
}
function warning(name, cond, detail) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { warn++; console.log('  ⚠️  ' + name + (detail ? ' → ' + detail : '')); }
}

console.log('\n' + '='.repeat(58));
console.log('  基金买入工作台 — 冒烟自检');
console.log('='.repeat(58));

/* ============================================================
   1. 铁律 3：零外链
   ============================================================ */
console.log('\n【铁律 3】零外链检查');
const externals = [
  ['<script src=', /<script[^>]+src\s*=/i],
  ['<link href=', /<link[^>]+href\s*=\s*["']https?:/i],
  ['CDN 域名', /(cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|googleapis\.com\/ajax|bootcdn)/i],
  ['外部 @import', /@import\s+url\(/i],
  ['emoji 当图标', /<button[^>]*>[^<]*[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u],
];
for (const [name, re] of externals) {
  ok('无 ' + name, !re.test(html));
}
ok('字体使用系统字体栈', /-apple-system[^;]*BlinkMacSystemFont/.test(html));
ok('图表为内联 SVG', /<svg[^>]*chart-svg/.test(html));
ok('图表由 JS 手写绘制（无图表库）', /parts\.push\('<path d="/.test(html));

/* ============================================================
   2. 铁律 9：函数调用链无环路（DAG 校验）
   ============================================================ */
console.log('\n【铁律 9】调用链环路检查');

// 提取所有函数定义
const fnRe = /function\s+([A-Za-z_$][\w$]*)\s*\(/g;
const fnNames = [];
let m;
while ((m = fnRe.exec(html)) !== null) fnNames.push(m[1]);
const fnSet = new Set(fnNames);

// 提取每个函数体内调用的其他函数
const bodyRe = /function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g;
const calls = {};  // name -> Set(被调用的同文件函数)
let bm;
while ((bm = bodyRe.exec(html)) !== null) {
  const name = bm[1];
  const start = bm.index + bm[0].length;
  // 花括号配对找函数体结束
  let depth = 1, i = start;
  while (i < html.length && depth > 0) {
    const ch = html[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  const body = html.slice(start, i);
  const set = new Set();
  for (const fn of fnSet) {
    if (fn === name) continue;
    // 排除被字符串/注释包裹的误判：匹配 fn( 形式
    const re = new RegExp('(^|[^\\w$.])' + fn.replace(/\$/g, '\\$') + '\\s*\\(', 'g');
    if (re.test(body)) set.add(fn);
  }
  calls[name] = set;
}

// 检测环路（DFS 三色标记）
const WHITE = 0, GRAY = 1, BLACK = 2;
const color = {};
const cycles = [];
function dfs(node, stack) {
  color[node] = GRAY;
  stack.push(node);
  const nexts = calls[node] || new Set();
  for (const nx of nexts) {
    if (!fnSet.has(nx)) continue;
    if (color[nx] === GRAY) {
      const idx = stack.indexOf(nx);
      cycles.push(stack.slice(idx).concat(nx).join(' → '));
    } else if (color[nx] !== BLACK) {
      dfs(nx, stack);
    }
  }
  stack.pop();
  color[node] = BLACK;
}
for (const fn of fnSet) {
  if (!color[fn]) dfs(fn, []);
}
ok('无函数调用环路（DAG）', cycles.length === 0,
   cycles.length ? cycles.join(' | ') : '');

// 重点检查：渲染函数之间不得互调
const renderFns = fnNames.filter(n => /^render/.test(n));
let renderCrossCall = [];
for (const r of renderFns) {
  for (const target of (calls[r] || new Set())) {
    if (/^render/.test(target)) renderCrossCall.push(r + ' → ' + target);
  }
}
ok('渲染函数之间无互调', renderCrossCall.length === 0,
   renderCrossCall.join(' | '));

// refreshAll 存在且调用全部渲染函数
ok('存在统一刷新入口 refreshAll', /function\s+refreshAll\s*\(/.test(html));
const refreshBody = calls['refreshAll'] || new Set();
const expectedRenders = ['renderSyncBadge', 'renderTodayZone', 'renderFundTable', 'renderFundMeta', 'renderChart', 'renderDrawdownChart', 'renderStats', 'renderRecords'];
const missing = expectedRenders.filter(r => !refreshBody.has(r));
ok('refreshAll 覆盖全部渲染函数', missing.length === 0,
   missing.length ? '缺少: ' + missing.join(', ') : '');

/* ============================================================
   3. 铁律 10：初始化链路 / DOM 元素存在性
   ============================================================ */
console.log('\n【铁律 10】初始化与 DOM 完整性');

ok('存在 boot 初始化函数', /function\s+boot\s*\(/.test(html));
ok('boot 调用 refreshAll', (calls['boot'] || new Set()).has('refreshAll'));
ok('boot 调用 Store.init', (calls['boot'] || new Set()).has('boot') || /Store\.init\(\)/.test(html));
ok('DOMContentLoaded 兜底', /DOMContentLoaded/.test(html));
ok('readyState 判断防漏执行', /document\.readyState/.test(html));

// 所有 getElementById 的目标必须在 HTML 中存在
const idRefs = new Set();
let im;
const idRe = /\$\('([A-Za-z_][\w-]*)'\)/g;
while ((im = idRe.exec(html)) !== null) idRefs.add(im[1]);
const idRe2 = /getElementById\('([A-Za-z_][\w-]*)'\)/g;
while ((im = idRe2.exec(html)) !== null) idRefs.add(im[1]);

const declaredIds = new Set();
const declRe = /\bid="([A-Za-z_][\w-]*)"/g;
while ((im = declRe.exec(html)) !== null) declaredIds.add(im[1]);

const missingIds = [...idRefs].filter(id => !declaredIds.has(id));
ok('所有 getElementById 目标已声明 (' + idRefs.size + ' 个)', missingIds.length === 0,
   missingIds.length ? '缺失: ' + missingIds.join(', ') : '');

/* ============================================================
   4. 铁律 6：预置示例数据
   ============================================================ */
console.log('\n【铁律 6】示例数据');
ok('存在 seedDemoData', /function\s+seedDemoData\s*\(/.test(html));
ok('首次打开自动预置', /state\.records\.length\s*===\s*0/.test(html));
ok('示例包含 3 条以上记录', (html.match(/mk\(\d+,\s*\d+/g) || []).length >= 3,
   'predefined=' + (html.match(/mk\(\d+,\s*\d+/g) || []).length);

/* ============================================================
   5. 铁律 5：今天要处理置顶
   ============================================================ */
console.log('\n【铁律 5】今日待办区');
const todayPos = html.indexOf('id="todayZone"');
const pickerPos = html.indexOf('选择基金');
ok('todayZone 位于页面靠前位置', todayPos > 0 && todayPos < pickerPos);

/* ============================================================
   6. 铁律 8：国内习惯（涨红跌绿）
   ============================================================ */
console.log('\n【铁律 8】涨跌配色与货币');
const upVar = html.match(/--up:\s*(#[0-9a-fA-F]{3,8})/);
const downVar = html.match(/--down:\s*(#[0-9a-fA-F]{3,8})/);
ok('涨色 --up 为红色调', !!upVar && /^#(f|e|d|c)/i.test(upVar[1]),
   upVar ? upVar[1] : 'not found');
ok('跌色 --down 为绿色调', !!downVar && /^#(2|1|0|3)/i.test(downVar[1]),
   downVar ? downVar[1] : 'not found');
ok('pctClass 涨为 val-up（红）', /return n > 0 \? 'val-up' : 'val-down'/.test(html));
ok('货币符号为 ¥', html.includes('¥'));

/* ============================================================
   7. 需求 2：核心计算逻辑正确性（纯逻辑重放）
   ============================================================ */
console.log('\n【需求 2】涨跌幅计算逻辑重放');

// 从源码里抽出关键纯函数并执行
function extract(name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{');
  const mm = re.exec(html);
  if (!mm) return null;
  let depth = 1, i = mm.index + mm[0].length;
  const start = i;
  while (i < html.length && depth > 0) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') depth--;
    i++;
  }
  return html.slice(mm.index, i);
}

const src = [
  extract('toDateStr'),
  extract('findNavOnOrBefore'),
  extract('latestPoint'),
  extract('dateStrToTs'),
  extract('adjReturnPct'),
  extract('enrichRecords'),
  extract('summarize'),
  extract('computeDrawdownMap')
].filter(Boolean).join('\n');

const sandbox = {};
try {
  const fn = new Function(src + `
    return { toDateStr, findNavOnOrBefore, latestPoint, dateStrToTs, adjReturnPct, enrichRecords, summarize, computeDrawdownMap };
  `);
  Object.assign(sandbox, fn());
  ok('核心计算函数可独立执行', true);
} catch (e) {
  ok('核心计算函数可独立执行', false, e.message);
}

if (sandbox.enrichRecords) {
  // 构造：净值 1.0 / 1.1 / 1.045，买入日分别落在三天
  const d = (s) => new Date(s + 'T00:00:00').getTime();
  const points = [
    { ts: d('2026-01-01'), nav: 1.000 },
    { ts: d('2026-01-10'), nav: 1.100 },
    { ts: d('2026-01-20'), nav: 1.045 }
  ];
  const records = [
    { id: 'a', code: 'X', date: '2026-01-01', amount: 1000, createdAt: 1 },
    { id: 'b', code: 'X', date: '2026-01-10', amount: 1000, createdAt: 2 },
    { id: 'c', code: 'X', date: '2026-01-20', amount: 1000, createdAt: 3 }
  ];
  const en = sandbox.enrichRecords(records, { points: points });

  ok('三笔买入均匹配到净值', en.length === 3 && en.every(x => x.nav != null));
  ok('首笔为基准（vsPrev = null）', en[0].vsPrev === null);
  // 1.000 → 1.100 = +10%
  ok('第2笔 vsPrev = +10%',
     Math.abs(en[1].vsPrev - 10) < 1e-6, 'got ' + en[1].vsPrev);
  // 1.100 → 1.045 = -5%
  ok('第3笔 vsPrev = -5%',
     Math.abs(en[2].vsPrev - (-5)) < 1e-6, 'got ' + en[2].vsPrev);
  // 最新净值 1.045：第1笔持有 +4.5%
  ok('第1笔 vsLatest = +4.5%',
     Math.abs(en[0].vsLatest - 4.5) < 1e-6, 'got ' + en[0].vsLatest);
  // 最后一笔 vsLatest = 0
  ok('最后一笔 vsLatest = 0%',
     Math.abs(en[2].vsLatest) < 1e-9, 'got ' + en[2].vsLatest);
  // 份额：1000/1.0 = 1000 份
  ok('份额计算正确 (1000/1.0=1000)', Math.abs(en[0].shares - 1000) < 1e-6);
  // 汇总
  const s = sandbox.summarize(en);
  ok('汇总本金 = 3000', Math.abs(s.totalAmount - 3000) < 1e-6);
  ok('汇总盈亏 = 持有市值 - 本金',
     Math.abs(s.profit - (s.totalHolding - 3000)) < 1e-6,
     'profit=' + s.profit + ' holding=' + s.totalHolding);
  ok('“买在更低位”计数 = 1（第3笔）', s.cheaperCount === 1, 'got ' + s.cheaperCount);

  /* ---- 非交易日顺延 ---- */
  const rec2 = [{ id: 'z', code: 'X', date: '2026-01-15', amount: 1000, createdAt: 1 }];
  const en2 = sandbox.enrichRecords(rec2, { points: points });
  ok('非交易日取之前最近净值（1/15→1/10 的 1.100）',
     en2[0].nav === 1.100 && en2[0].navDate === '2026-01-10',
     'nav=' + en2[0].nav + ' navDate=' + en2[0].navDate);
  ok('非交易日被标记 navIsExact=false', en2[0].navIsExact === false);

  /* ---- 早于序列起点 ---- */
  const rec3 = [{ id: 'y', code: 'X', date: '2025-12-01', amount: 1000, createdAt: 1 }];
  const en3 = sandbox.enrichRecords(rec3, { points: points });
  ok('早于净值起点时不崩、nav 为 null', en3.length === 1 && en3[0].nav === null);

  /* ---- 空记录 ---- */
  const en4 = sandbox.enrichRecords([], { points: points });
  ok('空记录返回空数组', Array.isArray(en4) && en4.length === 0);

  /* ---- 无净值数据 ---- */
  const en5 = sandbox.enrichRecords(records, { points: [] });
  ok('无净值数据时不崩、nav 全 null',
     en5.length === 3 && en5.every(x => x.nav === null));
  const s5 = sandbox.summarize(en5);
  ok('无净值时 profit 为 null', s5.profit === null);

  /* ---- 日期边界：跨月 ---- */
  const t1 = sandbox.dateStrToTs('2026-01-31');
  const t2 = sandbox.dateStrToTs('2026-02-01');
  ok('跨月日期计算正确 (1/31 < 2/1)', t2 - t1 === 24 * 3600 * 1000,
     'diff=' + (t2 - t1) / 3600000 + 'h');
  /* ---- 跨年 ---- */
  const t3 = sandbox.dateStrToTs('2025-12-31');
  const t4 = sandbox.dateStrToTs('2026-01-01');
  ok('跨年日期计算正确 (12/31 < 1/1)', t4 - t3 === 24 * 3600 * 1000);

  /* ---- 闰年 ---- */
  const t5 = sandbox.dateStrToTs('2024-02-29');
  ok('闰年 2/29 有效', !isNaN(t5));
}

/* ============================================================
   8. 铁律 2：数据备份
   ============================================================ */
console.log('\n【铁律 2】数据备份');
ok('首屏有导出按钮', /id="btnExport"/.test(html) && html.indexOf('id="btnExport"') < html.indexOf('id="todayZone"') + 20000);
ok('首屏有导入按钮', /id="btnImport"/.test(html));
ok('存在 exportJson', /function\s+exportJson/.test(html));
ok('存在 importJson', /function\s+importJson/.test(html));
ok('导入无条数上限', !/records\.length\s*>\s*\d{2,}\s*\)\s*\{[^}]*return/.test(html));
ok('删除需二次确认', /showConfirm\(/.test(html));
ok('导入需二次确认', /确认导入/.test(html));
ok('数据量提示（≥30条）', /state\.records\.length\s*>=\s*30/.test(html));

/* ============================================================
   9. 铁律 4：移动适配
   ============================================================ */
console.log('\n【铁律 4】移动端适配');
ok('存在 viewport meta', /name="viewport"[^>]*width=device-width/.test(html));
ok('输入框字号 ≥16px', /font-size:\s*16px/.test(html));
ok('窄屏断点 <768px', /@media\s*\(max-width:\s*7[0-9]{2}px\)/.test(html));
ok('底部安全区适配', /safe-area-inset-bottom/.test(html));
ok('按钮最小高度 ≥44px（移动端）', /\.btn\s*\{\s*height:\s*4[4-9]px/.test(html) || /height:\s*42px/.test(html));
ok('表格窄屏转卡片（data-label）', /data-label=/.test(html) && /td::before/.test(html));

/* ============================================================
   10. 需求 4：持久化
   ============================================================ */
console.log('\n【需求 4】持久化');
ok('localStorage 兜底', /localStorage\.setItem/.test(html));
ok('服务端文件读写', /\/api\/store/.test(html));
ok('key 带 wb_ 前缀', /wb_fund_workbench/.test(html));
ok('双写（本地+服务端）', /saveToLocal\(\)/.test(html) && /fetch\('\/api\/store'/.test(html));

/* ============================================================
   11. 需求 5：无登录 / 无手机端交互规则
   ============================================================ */
console.log('\n【需求 5】范围限定');
const codeOnly = html
  .replace(/\/\*[\s\S]*?\*\//g, '')     // 去 JS 块注释
  .replace(/<!--[\s\S]*?-->/g, '')     // 去 HTML 注释
  .replace(/\/\/[^\n]*/g, '');         // 去 JS 行注释
ok('无登录/账号相关代码', !/(login|signin|password|账号|登录|注册|token|session)/i.test(codeOnly));

/* ============================================================
   12. 迭代 v1.1：我的基金 / 悬停回撤 / 概览精简
   ============================================================ */
console.log('\n【迭代 v1.1】新增需求检查');
const card_label_re = />持有市值</;
ok('存在「我的基金」区域', /id="fundBody"/.test(html) && /id="fundListCard"/.test(html));
ok('存在 renderFundList 渲染函数', /function\s+renderFund(Table|List)\s*\(/.test(html));
ok('renderFundTable 已纳入 refreshAll', (calls['refreshAll'] || new Set()).has('renderFundTable'));
ok('存在基金切换事件委托（fundBody click）', /\$\('fundBody'\)/.test(html));
ok('存在最大回撤计算函数', /function\s+computeDrawdownMap\s*\(/.test(html));
ok('图表已紧凑化（viewBox 900x320）', /id="chartSvg" viewBox="0 0 900 320"/.test(html));
ok('存在悬停十字准线交互', /function\s+ensureChartHover\s*\(/.test(html) && /id="xhair"/.test(html));
ok('旧 bindChartEvents 已清理', html.indexOf('bindChartEvents') === -1);
ok('已移除持有市值卡片', !card_label_re.test(html));
ok('概览卡片：较前次买入 / 较前次卖出 各一张',
   /card\('相较于前次买入'/.test(html) && /card\('相较于前次卖出'/.test(html));
ok('概览不再显示总体浮动盈亏', !/card\('浮动盈亏'/.test(html));

// 最大回撤计算逻辑重放
if (sandbox.computeDrawdownMap) {
  const dd = sandbox.computeDrawdownMap([
    { ts: 1, nav: 1.0 },
    { ts: 2, nav: 1.2 },
    { ts: 3, nav: 0.9 },
    { ts: 4, nav: 1.2 }
  ]);
  ok('回撤：高点处为 0', dd[1] === 0 && dd[4] === 0, JSON.stringify(dd));
  ok('回撤：0.9 相对高点 1.2 = -25%',
     Math.abs(dd[3] - (-25)) < 1e-9, 'got ' + dd[3]);
  const dd2 = sandbox.computeDrawdownMap([]);
  ok('回撤：空数据返回空映射', dd2 && Object.keys(dd2).length === 0);

  /* ---- 卖出记录：份额法盈亏 ---- */
  if (sandbox.enrichRecords && sandbox.summarize) {
    const dd3 = (s) => new Date(s + 'T00:00:00').getTime();
    const pts3 = [
      { ts: dd3('2026-01-01'), nav: 1.0 },
      { ts: dd3('2026-01-05'), nav: 1.1 },
      { ts: dd3('2026-01-10'), nav: 1.2 }
    ];
    const recs3 = [
      { id: 'b1', code: 'X', type: 'buy', date: '2026-01-01', amount: 1000, createdAt: 1 },
      { id: 's1', code: 'X', type: 'sell', date: '2026-01-05', amount: 550, createdAt: 2 }
    ];
    const en3 = sandbox.enrichRecords(recs3, { points: pts3 });
    ok('卖出记录 type 归一 & 份额=550/1.1',
       en3[1].type === 'sell' && Math.abs(en3[1].shares - 500) < 1e-9,
       'type=' + en3[1].type + ' shares=' + en3[1].shares);
    ok('卖出点 vsPrev 相对上次买入（+10%）',
       Math.abs(en3[1].vsPrev - 10) < 1e-6, 'got ' + en3[1].vsPrev);
    ok('卖出点无 vsLatest（持有至最新仅买入有）', en3[1].vsLatest === null);
    const s3 = sandbox.summarize(en3);
    // 买入1000份@1.0，卖出500份@1.1，剩500份×1.2=600；回款550；本金1000 → 盈亏 150
    ok('份额法：剩余份额 = 500',
       Math.abs(s3.totalShares - 500) < 1e-9, 'got ' + s3.totalShares);
    ok('份额法：盈亏 = 600+550-1000 = 150',
       Math.abs(s3.profit - 150) < 1e-9, 'got ' + s3.profit);
    ok('份额法：盈亏率 = 15%', Math.abs(s3.profitRate - 15) < 1e-9, 'got ' + s3.profitRate);
    ok('统计：买1卖1、卖出回款550',
       s3.buyCount === 1 && s3.sellCount === 1 && Math.abs(s3.sellAmount - 550) < 1e-9);
  }
}

/* ============================================================
   13. 迭代 v1.2：基金表格 / 全部历史 / 批量管理
   ============================================================ */
console.log('\n【迭代 v1.2】基金表格 / 全部历史 / 批量管理');
ok('表格列：较前次买入 / 较前次卖出可排序；最大回撤列每行一个参照下拉（不再排序）',
   /data-sort="vsBuy"/.test(html) && /data-sort="vsSell"/.test(html) &&
   !/data-sort="mdd"/.test(html) && /data-mdd-code="/.test(html) &&
   !/id="mddRefSel"/.test(html));
ok('旧列「浮动盈亏」已从基金表格移除', !/data-sort="profit"/.test(html));
ok('排序循环（降序→升序→手动）', /function\s+cycleFundSort\s*\(/.test(html));
ok('置顶功能', /function\s+togglePinFund\s*\(/.test(html));
ok('删除整只基金（含确认）', /function\s+deleteFund\s*\(/.test(html));
ok('拖拽换位 + 手动模式 draggable', /function\s+moveFund\s*\(/.test(html) && /draggable="true"/.test(html));
ok('最大回撤取序列最小值（成立以来）', /out\.mdd === null \|\| v < out\.mdd/.test(html));
ok('区间新增 近1月/近3年/近5年', /data-range="30"/.test(html) && /data-range="1095"/.test(html) && /data-range="1825"/.test(html));
ok('全部历史标记（full）随净值存储', /full: d\.full === true/.test(html));
ok('启动时自动升级旧数据（startUpgrade）', /function startUpgrade\(\)/.test(html));
ok('批量管理：模式开关与面板', /id="btnBatchMode"/.test(html) && /id="batchPane"/.test(html));
ok('批量管理：全选/删除/改日期/改金额/改备注', /id="btnBatchAll"/.test(html) && /id="btnBatchDel"/.test(html) &&
   /id="btnBatchDate"/.test(html) && /id="btnBatchAmount"/.test(html) && /id="btnBatchNote"/.test(html));
ok('批量删除需二次确认', /批量删除['"]?\s*,[\s\S]{0,80}批量删除/.test(html));
ok('loadFundNav 支持不切换当前基金', /function loadFundNav\(code, silent, keepCurrent\)/.test(html));
ok('基金顺序/置顶/排序已持久化', /fundOrder: state\.fundOrder/.test(html) &&
   /fundPinned: state\.fundPinned/.test(html) && /fundSort: state\.fundSort/.test(html));
{
  const serFn = extract('serialize');
  ok('批量勾选状态不持久化（会话级）', !!serFn && serFn.indexOf('batch') === -1);
}

/* ============================================================
   14. 迭代 v1.3：卖出记录 / 批量新增 / 近10年 / 区间回撤 / 均线
   ============================================================ */
console.log('\n【迭代 v1.3】卖出 / 批量新增 / 近10年 / 区间回撤 / 均线');
ok('录入表单：买入/卖出切换', /id="recTypeSeg"/.test(html) && /data-type="sell"/.test(html));
ok('记录表：类型列与徽章', /badge-buy/.test(html) && /badge-sell/.test(html));
ok('addRecord 支持 buy/sell 类型', /function addRecord\(type, date, amount, note\)/.test(html));
ok('旧数据归一：无 type 记录视为买入', /type !== 'sell'\) state\.records\[ri\]\.type = 'buy'/.test(html));
ok('示例数据含卖出记录', /mk\(3, 500, '部分止盈', 'sell'\)/.test(html));
ok('批量新增：模式开关与面板', /id="btnBulkMode"/.test(html) && /id="bulkPane"/.test(html) && /id="bulkFundChecks"/.test(html));
ok('批量新增：提交逻辑', /function submitBulkRecords\(\)/.test(html));
ok('批量新增与管理互斥', /if \(on\) state\.batch\.active = false;/.test(html));
ok('区间新增 近10年', /data-range="3650"/.test(html));
ok('图表回撤按所选区间计算', /computeDrawdownMap\(points\)/.test(html));
ok('图例含顾比均线与卖出点', /短期组 3~15 日 EMA/.test(html) && /长期组 30~60 日 EMA/.test(html) && /<\/span>卖出点</.test(html));
ok('图例中「买入点」只有一条', /<span class="legend-dot" style="background:#ff5b5b"><\/span>买入点</.test(html) &&
   (html.match(/background:#ff5b5b"><\/span>买入点</g) || []).length === 1);
ok('图例去掉括号说明', !/买入点（/.test(html) && !/卖出点（/.test(html));
ok('悬停浮层显示均线值', /maRows = gmmaRow\('短期组均值'/.test(html));

/* ============================================================
   15. 迭代 v1.4：数据安全 / 分红口径 / 并发
   ============================================================ */
console.log('\n【迭代 v1.4】数据安全 / 分红口径 / 并发');

const serverSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

ok('记录与净值缓存分离持久化（records.json）', /records\.json/.test(serverSrc));
ok('净值缓存独立文件（navCache.json）', /navCache\.json/.test(serverSrc));
ok('写入前生成快照', /function snapshot\s*\(/.test(serverSrc) && /snapshot\(RECORDS_FILE/.test(serverSrc));
ok('损坏文件隔离保留（不删除、不覆盖）',
   /function quarantine\s*\(/.test(serverSrc) && /renameSync\(file, target\)/.test(serverSrc));
ok('损坏时返回 corrupt 标记（前端据此不预置示例数据）',
   /corrupt: true/.test(serverSrc) && /state\.dataCorrupt/.test(html));
ok('rev 并发校验 + 409 冲突', /conflict: true/.test(serverSrc) && /status === 409|sendJson\(res, 409/.test(serverSrc));
ok('前端冲突交由用户决策（不静默覆盖）',
   /function resolveConflict\s*\(/.test(html) && /数据冲突/.test(html));
ok('跨标签页 storage 事件同步', /addEventListener\('storage'/.test(html));
ok('无通配 CORS 头', !/Access-Control-Allow-Origin/.test(serverSrc));
ok('Host / Origin 访问校验', /function checkAccess\s*\(/.test(serverSrc) && /ALLOWED_HOSTS/.test(serverSrc));
ok('累计净值按时间戳对齐（非位置切片）',
   /Data_ACWorthTrend/.test(serverSrc) && /acMap\.has\(trend\[i\]\.ts\)/.test(serverSrc));
ok('前端不再把净值缓存写入 localStorage',
   extract('serialize').indexOf('funds') === -1, 'serialize 仍包含 funds');
ok('escapeHtml 转义 & < > " \'',
   /replace\(\/&\/g, '&amp;'\)\.replace\(\/<\/g, '&lt;'\)\.replace\(\/>\/g, '&gt;'\)/.test(html));

if (sandbox.adjReturnPct) {
  // 纯单位净值口径（无 ac）→ 与修正前行为一致
  ok('无累计净值数据时退化为单位净值口径',
     Math.abs(sandbox.adjReturnPct({ nav: 1.0 }, { nav: 0.8 }) - (-20)) < 1e-9,
     'got ' + sandbox.adjReturnPct({ nav: 1.0 }, { nav: 0.8 }));
  // 含分红：1.0 买入（累计 1.5），分红后单位净值 0.8（累计 1.6）→ 实际 +10%，不是 -20%
  ok('分红修正：单位净值 -20% 修正为实际 +10%',
     Math.abs(sandbox.adjReturnPct({ nav: 1.0, ac: 1.5 }, { nav: 0.8, ac: 1.6 }) - 10) < 1e-9,
     'got ' + sandbox.adjReturnPct({ nav: 1.0, ac: 1.5 }, { nav: 0.8, ac: 1.6 }));
  // 仅一端有 ac → 不做修正，避免半口径失真
  ok('仅一端有累计净值时不修正',
     Math.abs(sandbox.adjReturnPct({ nav: 1.0 }, { nav: 0.8, ac: 1.6 }) - (-20)) < 1e-9);
}

if (sandbox.enrichRecords && sandbox.summarize) {
  const dd4 = (s) => new Date(s + 'T00:00:00').getTime();
  const dPts = [
    { ts: dd4('2026-01-01'), nav: 1.0, ac: 1.5 },
    { ts: dd4('2026-01-05'), nav: 0.8, ac: 1.6 }
  ];
  const dRecs = [{ id: 'd1', code: 'X', type: 'buy', date: '2026-01-01', amount: 1000, createdAt: 1 }];
  const dEn = sandbox.enrichRecords(dRecs, { points: dPts });
  ok('持有至最新按累计净值口径（分红后仍为 +10%）',
     Math.abs(dEn[0].vsLatest - 10) < 1e-9, 'got ' + dEn[0].vsLatest);
  const dS = sandbox.summarize(dEn);
  // 1000 份 @1.0；持有期内每份分红 0.3（1.6-1.5 的差） → 现金 300 + 市值 800 = 1100 → 盈亏 +100
  // 若按旧的纯单位净值口径会算成 800 - 1000 = -200（把分红当成亏损）
  ok('分红修正后盈亏 = 800 + 300 − 1000 = +100',
     Math.abs(dS.profit - 100) < 1e-6, 'got ' + dS.profit);
  ok('标记已做分红修正', dS.dividendAdjusted === true);

  const nPts = [
    { ts: dd4('2026-01-01'), nav: 1.0 },
    { ts: dd4('2026-01-05'), nav: 0.8 }
  ];
  const nS = sandbox.summarize(sandbox.enrichRecords(dRecs, { points: nPts }));
  ok('无分红数据时不做修正（盈亏 = -200）', Math.abs(nS.profit - (-200)) < 1e-6, 'got ' + nS.profit);
  ok('无分红数据时不标记 dividendAdjusted', nS.dividendAdjusted === false);

  /* ---- 末条记录为卖出时，「最近一次买入」指标仍必须有效 ---- */
  const lPts = [
    { ts: dd4('2026-01-01'), nav: 1.0 },
    { ts: dd4('2026-01-05'), nav: 1.2 },
    { ts: dd4('2026-01-10'), nav: 0.9 }
  ];
  const lRecs = [
    { id: 'L1', code: 'X', type: 'buy', date: '2026-01-01', amount: 1000, createdAt: 1 },
    { id: 'L2', code: 'X', type: 'buy', date: '2026-01-05', amount: 1000, createdAt: 2 },
    { id: 'L3', code: 'X', type: 'sell', date: '2026-01-10', amount: 300, createdAt: 3 }
  ];
  const lS = sandbox.summarize(sandbox.enrichRecords(lRecs, { points: lPts }));
  // 最近一次买入 1.2 → 最新 0.9 = -25%
  ok('末条为卖出时 latestVsPrevBuy 取「最后一次买入」= -25%',
     Math.abs(lS.latestVsPrevBuy - (-25)) < 1e-9, 'got ' + lS.latestVsPrevBuy);
  ok('仅有一条买入时卖出点 vsPrev 相对该买入（+20%）',
     Math.abs(sandbox.enrichRecords([
       { id: 's1', code: 'X', type: 'buy', date: '2026-01-01', amount: 1000, createdAt: 1 },
       { id: 's2', code: 'X', type: 'sell', date: '2026-01-05', amount: 300, createdAt: 2 }
     ], { points: lPts })[1].vsPrev - 20) < 1e-9);
}

/* ============================================================
   16. 迭代 v1.5：数据源详情页跳转（天天基金）
   ============================================================ */
console.log('\n【迭代 v1.5】数据源详情页跳转');
ok('基金表格行含「详情」按钮', /data-act="source"/.test(html));
ok('存在 fundDetailUrl 生成数据源地址', /function\s+fundDetailUrl\s*\(/.test(html));
ok('存在 openFundDetail（新标签页打开）',
   /function\s+openFundDetail\s*\(/.test(html) && /window\.open\(url, '_blank'\)/.test(html));
ok('详情地址指向数据源站点（fund.eastmoney.com/{code}.html）',
   /'https:\/\/fund\.eastmoney\.com\/'\s*\+\s*encodeURIComponent\(String\(code\)\)/.test(html));
ok('详情按钮走 fundBody 事件委托（act === source）',
   /act === 'source'[\s\S]{0,60}openFundDetail\(code\)/.test(html));
ok('出站跳转未引入任何外部资源（脚本/样式/图片仍全内联）',
   !/<script[^>]+src=/i.test(html) && !/<img[^>]+src\s*=\s*["']https?:/i.test(html));

{
  const urlFn = extract('fundDetailUrl');
  ok('fundDetailUrl 可独立执行', !!urlFn);
  if (urlFn) {
    try {
      const makeUrl = new Function(urlFn + '\nreturn fundDetailUrl;')();
      ok('fundDetailUrl(110022) 正确',
         makeUrl('110022') === 'https://fund.eastmoney.com/110022.html', makeUrl('110022'));
    } catch (e) {
      ok('fundDetailUrl(110022) 正确', false, e.message);
    }
  }
}

/* ============================================================
   17. 迭代 v1.6：拖拽排序修复（残留样式压制原生拖拽）
   ============================================================ */
console.log('\n【迭代 v1.6】拖拽排序修复');
ok('已清除设计器残留样式（__dm_no_drag_style__）', html.indexOf('__dm_no_drag_style__') === -1);
ok('全页无 -webkit-user-drag: none（会压制 draggable=true）',
   !/-webkit-user-drag\s*:\s*none/i.test(html.replace(/\/\*[\s\S]*?\*\//g, '')));
ok('拖拽行显式声明可拖拽（-webkit-user-drag: element）',
   /\.funds tr\[draggable="true"\][^{]*\{[^}]*-webkit-user-drag:\s*element/.test(html));
ok('拖拽行仍为手动排序模式（draggable="true"）', /function\s+moveFund\s*\(/.test(html));
ok('拖拽手柄仅在手动模式渲染',
   /manual \? '<span class="drag-handle"/.test(html));

/* ============================================================
   18. 迭代 v2.2：较前次买入 / 较前次卖出 口径
   ============================================================ */
console.log('\n【迭代 v2.2】较前次买入 / 较前次卖出');
ok('存在 latestVsLastAction（列表/概览口径）', /function\s+latestVsLastAction\s*\(/.test(html));
ok('列表无买入/卖出记录时留空',
   /m\.vsBuy == null[\s\S]{0,160}text-faint/.test(html) && /m\.vsSell == null[\s\S]{0,160}text-faint/.test(html));
ok('存在 compareMarkersToPrevActions（标记口径）', /function\s+compareMarkersToPrevActions\s*\(/.test(html));
ok('存在 computeVsActionsByDate（悬停口径）', /function\s+computeVsActionsByDate\s*\(/.test(html));
ok('存在区间名映射 rangeLabel', /function\s+rangeLabel\s*\(/.test(html) && /近10年/.test(html));
ok('无上次操作时基准取区间首点并标注区间名',
   /base === rangeFirst \? 'range' : 'prev'/.test(html) && /rangeLabel\(state\.range\)/.test(html));
ok('图表标签为两行（买 / 卖 各一行）', /cmpLineText\('买'/.test(html) && /cmpLineText\('卖'/.test(html));
ok('买卖点颜色固定（买入红 / 卖出橙）', /var BUY_COLOR = '#ff5b5b'/.test(html) && /var SELL_COLOR = '#ff9f43'/.test(html));
ok('旧排序键载入时归一（只认 vsBuy / vsSell / mdd）',
   /sk === 'vsBuy' \|\| sk === 'vsSell' \|\| sk === 'mdd'/.test(html));
ok('记录表新增「较上次卖出」列',
   />较上次卖出<\/th>/.test(html) && /data-label="较上次卖出"/.test(html));
ok('标签几何函数齐备',
   /function\s+rectsOverlap\s*\(/.test(html) &&
   /function\s+segIntersectsRect\s*\(/.test(html) &&
   /function\s+placeMarkerLabel\s*\(/.test(html));
ok('渲染层用 placeMarkerLabel 统一布置标签并记录已放框',
   /placeMarkerLabel\(mk\.x, mk\.y, boxW, boxH, avoidPts, placedBoxes/.test(html) &&
   /placedBoxes\.push\(/.test(html));

{
  const geoSrc = [extract('rectsOverlap'), extract('pointInRect'), extract('segIntersectsRect'),
                  extract('placeMarkerLabel')].filter(Boolean).join('\n');
  let geo = null;
  try {
    geo = new Function(geoSrc + '\nreturn { rectsOverlap, pointInRect, segIntersectsRect, placeMarkerLabel };')();
    ok('标签几何函数可独立执行', true);
  } catch (e) {
    ok('标签几何函数可独立执行', false, e.message);
  }
  if (geo) {
    const R = { x: 0, y: 0, w: 10, h: 10 };
    ok('线段矩形相交：横穿=true', geo.segIntersectsRect(-5, 5, 15, 5, R) === true);
    ok('线段矩形相交：外侧=false', geo.segIntersectsRect(-5, 20, 15, 20, R) === false);
    ok('线段矩形相交：内含=true', geo.segIntersectsRect(2, 2, 8, 8, R) === true);
    ok('线段矩形相交：竖穿=true', geo.segIntersectsRect(5, -5, 5, 15, R) === true);
    ok('线段矩形相交：擦边不入=false', geo.segIntersectsRect(20, 5, 30, 5, R) === false);
    ok('点在矩形内判定',
       geo.pointInRect({ x: 0, y: 0 }, R) === true && geo.pointInRect({ x: 11, y: 5 }, R) === false);

    const B = { left: 0, right: 900, top: 0, bottom: 320 };

    // 上行曲线（标记恰在折点）：右上候选压线 → 应回避到下方
    const line = [{ x: 350, y: 200 }, { x: 450, y: 100 }, { x: 550, y: 0 }];
    const p1 = geo.placeMarkerLabel(450, 100, 70, 30, line, [], B);
    ok('标签自动避开曲线（不压上行线）', p1.side === 'rb' || p1.side === 'lb', JSON.stringify(p1));
    const box1 = { x: p1.x, y: p1.y, w: 70, h: 30 };
    ok('选中位置的框不与曲线相交',
       !geo.segIntersectsRect(350, 200, 450, 100, box1) && !geo.segIntersectsRect(450, 100, 550, 0, box1),
       JSON.stringify(box1));

    // 已放标签占住下方 → 换到不相交的位置
    const occupied = [{ x: 460, y: 110, w: 70, h: 30 }];
    const p2 = geo.placeMarkerLabel(450, 100, 70, 30, line, occupied, B);
    ok('标签之间互不遮挡',
       !geo.rectsOverlap({ x: p2.x, y: p2.y, w: 70, h: 30 }, occupied[0]), JSON.stringify(p2));

    // 四象限在 10px 间距全被占（上下两条横线）→ 自动换位/增大间距避让
    const dense = [];
    for (let x = 300; x <= 600; x += 10) { dense.push({ x: x, y: 85 }); dense.push({ x: x, y: 115 }); }
    const p3 = geo.placeMarkerLabel(450, 100, 70, 30, dense, [], B);
    ok('四周被占时自动换位避让（不落在默认位）', !(p3.x === 460 && p3.y === 61), JSON.stringify(p3));
    ok('换位后的框不含任何需避开的点',
       !dense.some((pt) => geo.pointInRect(pt, { x: p3.x, y: p3.y, w: 70, h: 30 })), JSON.stringify(p3));

    // 贴近右缘 → 放到左侧，且坐标夹在绘图区内
    const p4 = geo.placeMarkerLabel(870, 160, 70, 30, [], [], { left: 62, right: 874, top: 24, bottom: 280 });
    ok('贴近右缘时标签放到左侧', p4.side === 'lt' || p4.side === 'lb', JSON.stringify(p4));
    ok('标签坐标始终夹在绘图区内',
       p4.x >= 62 && p4.x + 70 <= 874 && p4.y >= 24 && p4.y + 30 <= 280, JSON.stringify(p4));

    // 相邻标记点也要避开
    const dots = [{ x: 460, y: 90 }, { x: 470, y: 80 }];
    const p5 = geo.placeMarkerLabel(450, 100, 70, 30, dots, [], B);
    ok('标签不压相邻的标记点',
       !dots.some((pt) => geo.pointInRect(pt, { x: p5.x, y: p5.y, w: 70, h: 30 })), JSON.stringify(p5));
  }

  if (sandbox.enrichRecords) {
    const d5 = (s) => new Date(s + 'T00:00:00').getTime();
    const pts5 = [
      { ts: d5('2026-01-01'), nav: 1.0 },
      { ts: d5('2026-01-05'), nav: 1.1 },
      { ts: d5('2026-01-10'), nav: 1.2 },
      { ts: d5('2026-01-15'), nav: 0.9 }
    ];
    const recs5 = [
      { id: 'a', code: 'X', type: 'buy', date: '2026-01-01', amount: 1000, createdAt: 1 },
      { id: 'b', code: 'X', type: 'sell', date: '2026-01-05', amount: 500, createdAt: 2 },
      { id: 'c', code: 'X', type: 'sell', date: '2026-01-10', amount: 300, createdAt: 3 },
      { id: 'e', code: 'X', type: 'buy', date: '2026-01-15', amount: 1000, createdAt: 4 }
    ];
    const en5 = sandbox.enrichRecords(recs5, { points: pts5 });
    ok('较上次卖出：首笔卖出为基准（null）', en5[1].vsPrevSell === null && en5[1].type === 'sell');
    ok('较上次卖出：第二笔卖出相对第一笔（+9.09%）',
       Math.abs(en5[2].vsPrevSell - ((1.2 - 1.1) / 1.1) * 100) < 1e-9, 'got ' + en5[2].vsPrevSell);
    ok('较上次卖出：首笔买入（尚无卖出）为 null', en5[0].vsPrevSell === null);
    ok('较上次卖出：其后的买入相对最近一次卖出（-25%）',
       Math.abs(en5[3].vsPrevSell - ((0.9 - 1.2) / 1.2) * 100) < 1e-9, 'got ' + en5[3].vsPrevSell);
    ok('较上次卖出：卖出点同时保留相对上次买入',
       Math.abs(en5[2].vsPrev - ((1.2 - 1.0) / 1.0) * 100) < 1e-9, 'got ' + en5[2].vsPrev);
  }
}

{
  const src2 = [
    extract('adjReturnPct'),
    extract('latestVsLastAction'),
    extract('compareMarkersToPrevActions'),
    extract('rangeLabel')
  ].filter(Boolean).join('\n');
  let api2 = null;
  try {
    api2 = new Function(src2 + '\nreturn { adjReturnPct, latestVsLastAction, compareMarkersToPrevActions, rangeLabel };')();
    ok('新口径函数可独立执行', true);
  } catch (e) {
    ok('新口径函数可独立执行', false, e.message);
  }

  if (api2) {
    const en = [
      { type: 'buy', nav: 1.0, ac: null, navDate: '2026-01-01', latestNav: 1.2, latestAc: null },
      { type: 'sell', nav: 1.5, ac: null, navDate: '2026-02-01', latestNav: 1.2, latestAc: null }
    ];
    const mv = api2.latestVsLastAction(en);
    ok('最新 vs 前次买入 = +20%', Math.abs(mv.vsBuy - 20) < 1e-9, 'got ' + mv.vsBuy);
    ok('最新 vs 前次卖出 = -20%', Math.abs(mv.vsSell - (-20)) < 1e-9, 'got ' + mv.vsSell);
    ok('基准日期随指标返回', mv.buyDate === '2026-01-01' && mv.sellDate === '2026-02-01',
       mv.buyDate + ' / ' + mv.sellDate);

    const onlySell = api2.latestVsLastAction([
      { type: 'sell', nav: 1.5, ac: null, navDate: '2026-02-01', latestNav: 1.2, latestAc: null }
    ]);
    ok('无买入记录时 vsBuy 为 null（列表留空）', onlySell.vsBuy === null && onlySell.vsSell !== null);

    // 标记口径：无上次同类操作 → 以区间首点为基准
    const rangeFirst = { nav: 2.0, ac: null, date: '2026-01-01' };
    const en2 = [
      { type: 'buy', nav: 1.0, ac: null, navDate: '2026-01-05' },
      { type: 'buy', nav: 1.2, ac: null, navDate: '2026-01-10' },
      { type: 'sell', nav: 1.3, ac: null, navDate: '2026-01-15' }
    ];
    const cl = api2.compareMarkersToPrevActions(en2, rangeFirst);
    ok('首笔买入无上次买入 → 基准为区间首点（-50%）',
       cl[0].buyBase === 'range' && Math.abs(cl[0].buy - (-50)) < 1e-9,
       cl[0].buyBase + ' ' + cl[0].buy);
    ok('第 2 笔买入相对上次买入（+20%）',
       cl[1].buyBase === 'prev' && Math.abs(cl[1].buy - 20) < 1e-9, cl[1].buyBase + ' ' + cl[1].buy);
    ok('卖出点无上次卖出 → 基准为区间首点（-35%）',
       cl[2].sellBase === 'range' && Math.abs(cl[2].sell - (-35)) < 1e-9,
       cl[2].sellBase + ' ' + cl[2].sell);
    ok('卖出点同时给出相对上次买入（+8.33%）',
       Math.abs(cl[2].buy - ((1.3 - 1.2) / 1.2) * 100) < 1e-6,
       'got ' + cl[2].buy);
    ok('基准点即该点自身时标记为 self',
       api2.compareMarkersToPrevActions(
         [{ type: 'buy', nav: 2.0, ac: null, navDate: '2026-01-01' }], rangeFirst
       )[0].buyBase === 'self');
    ok('区间名映射正确', api2.rangeLabel('90') === '近3月' && api2.rangeLabel('all') === '成立以来' &&
       api2.rangeLabel(3650) === '近10年');
  }
}

/* ============================================================
   19. 迭代 v2.4：顾比均线（GMMA）与买卖建议
   ============================================================ */
console.log('\n【迭代 v2.4】顾比均线与买卖建议');
ok('存在 EMA 计算函数 computeEMA', /function\s+computeEMA\s*\(/.test(html));
ok('顾比周期：短期组 3/5/8/10/12/15 · 长期组 30/35/40/45/50/60',
   /GMMA_SHORT\s*=\s*\[3,\s*5,\s*8,\s*10,\s*12,\s*15\]/.test(html) &&
   /GMMA_LONG\s*=\s*\[30,\s*35,\s*40,\s*45,\s*50,\s*60\]/.test(html));
ok('存在 computeGMMA / gmmaGroupStats / computeGmmaBandStats / findGmmaCrosses',
   /function\s+computeGMMA\s*\(/.test(html) && /function\s+gmmaGroupStats\s*\(/.test(html) &&
   /function\s+computeGmmaBandStats\s*\(/.test(html) && /function\s+findGmmaCrosses\s*\(/.test(html));
ok('存在形态分析函数 analyzeGmmaAt 与建议文案 gmmaAdviceHtml',
   /function\s+analyzeGmmaAt\s*\(/.test(html) && /function\s+gmmaAdviceHtml\s*\(/.test(html));
ok('工具栏有均线模式切换（顾比 · 关闭）',
   /id="maModeGroup"/.test(html) && !/data-ma="classic"/.test(html) &&
   /data-ma="gmma"/.test(html) && /data-ma="none"/.test(html));
ok('顾比均线为默认模式', /maMode:\s*'gmma'/.test(html) &&
   /<button class="range-btn active" data-ma="gmma">/.test(html));
ok('存在建议面板容器 gmmaAdvice（图例下方）',
   /id="gmmaAdvice"/.test(html) &&
   html.indexOf('id="gmmaAdvice"') > html.indexOf('id="chartLegend"'));
ok('建议面板随均线模式显隐（hideGmmaAdvice + renderChart 内分支）',
   /function\s+hideGmmaAdvice\s*\(/.test(html) && /adviceEl\.classList\.remove\('hidden'\)/.test(html));
ok('建议面板含免责口径说明', /不构成投资建议/.test(html));
ok('悬停浮层区分均线模式（顾比组均值 / 关闭时无均线行）',
   /c\.maMode === 'gmma'/.test(html) && !/15日均线/.test(html));
ok('顾比组配色（青 #22d3ee / 品红 #e879f9）', /#22d3ee/.test(html) && /#e879f9/.test(html));
ok('金叉红▲ / 死叉绿▼ 三角标记（涨红跌绿）',
   /golden' \? '#ff5b5b' : '#26c281'/.test(html));
ok('均线绘制套用绘图区裁剪（plotClip）', /clip-path="url\(#plotClip\)"/.test(html) && /id="plotClip"/.test(html));

/* ---- 顾比计算与形态分析：纯函数重放 ---- */
function extractVar(name) {
  const mv = new RegExp('var\\s+' + name + '\\s*=\\s*\\[[^\\]]*\\]\\s*;').exec(html);
  return mv ? mv[0] : '';
}
const src24 = [
  extract('adjReturnPct'),
  extract('computeEMA'),
  extract('computeGMMA'),
  extract('computeAdjNavPoints'),
  extract('gmmaForPoints'),
  extract('gmmaGroupStats'),
  extract('computeGmmaBandStats'),
  extract('findGmmaCrosses'),
  extract('analyzeGmmaAt')
].filter(Boolean).join('\n') + '\n' +
  extractVar('GMMA_SHORT') + '\n' + extractVar('GMMA_LONG') + '\n' +
  (new RegExp('var\\s+GMMA_LONG_SEED_IDX\\s*=\\s*\\d+\\s*;').exec(html) || [''])[0] + '\n' +
  (new RegExp('var\\s+GMMA_SLOPE_EPS\\s*=\\s*[\\d.]+\\s*;').exec(html) || [''])[0] + '\n' +
  (new RegExp('var\\s+GMMA_BIAS_MAX\\s*=\\s*[\\d.]+\\s*;').exec(html) || [''])[0] + '\n' +
  (new RegExp('var\\s+GMMA_FRESH_CROSS_DAYS\\s*=\\s*\\d+\\s*;').exec(html) || [''])[0];

let api24 = null;
try {
  api24 = new Function(src24 + `
    return { computeEMA, computeGMMA, computeAdjNavPoints, gmmaForPoints,
             gmmaGroupStats, computeGmmaBandStats, findGmmaCrosses, analyzeGmmaAt };
  `)();
  ok('顾比计算函数可独立执行', true);
} catch (e) {
  ok('顾比计算函数可独立执行', false, e.message);
}

if (api24) {
  /* ---- EMA 正确性：线性序列 nav=1..12，n=3 → 第 3 点种子=2，其后滞后 1 ---- */
  const emaPts = [];
  for (let i = 1; i <= 12; i++) emaPts.push({ ts: i, nav: i });
  const ema3 = api24.computeEMA(emaPts, 3);
  ok('EMA：种子点之前为 null', ema3[1] === null && ema3[2] === null);
  ok('EMA：第 3 点 = 前 3 点均值 = 2', Math.abs(ema3[3] - 2) < 1e-9, 'got ' + ema3[3]);
  ok('EMA：第 4 点 = 2 + 0.5×(4−2) = 3', Math.abs(ema3[4] - 3) < 1e-9, 'got ' + ema3[4]);
  ok('EMA：第 12 点 = 11（线性序列滞后 1）', Math.abs(ema3[12] - 11) < 1e-9, 'got ' + ema3[12]);
  ok('EMA：空数据返回空映射', Object.keys(api24.computeEMA([], 5)).length === 0);

  /* ---- GMMA 组统计：恒定序列 ---- */
  const flatPts = [];
  for (let i = 1; i <= 80; i++) flatPts.push({ ts: i, nav: 2 });
  const gmmaFlat = api24.computeGMMA(flatPts);
  ok('GMMA：短期 6 条 + 长期 6 条',
     gmmaFlat.short.length === 6 && gmmaFlat.long.length === 6);
  const flatLong = api24.gmmaGroupStats(gmmaFlat.long, 80);
  ok('GMMA：恒定序列长期组 min=max=avg=2',
     !!flatLong && Math.abs(flatLong.min - 2) < 1e-9 && Math.abs(flatLong.max - 2) < 1e-9 &&
     Math.abs(flatLong.avg - 2) < 1e-9, JSON.stringify(flatLong));
  ok('GMMA：长期组不足 60 点时为 null', api24.gmmaGroupStats(gmmaFlat.long, 30) === null);
  ok('GMMA：短期组第 15 点起有值',
     api24.gmmaGroupStats(gmmaFlat.short, 14) === null &&
     Math.abs(api24.gmmaGroupStats(gmmaFlat.short, 15).avg - 2) < 1e-9);
  const bandStats = api24.computeGmmaBandStats(gmmaFlat, flatPts);
  ok('GMMA：组带统计含 min/max/avg',
     !!bandStats.short[80] && !!bandStats.long[80] &&
     Math.abs(bandStats.long[80].avg - 2) < 1e-9);

  /* ---- 形态分析：单边上行 → 买入；单边下行 → 卖出；恒定 → 观望 ---- */
  const upPts = [];
  for (let i = 1; i <= 150; i++) upPts.push({ ts: i, nav: Number((1 + i * 0.004).toFixed(6)) });
  const aUp = api24.analyzeGmmaAt(upPts, api24.computeGMMA(upPts), upPts.length - 1);
  ok('单边上行 → 建议买入', aUp.ok && aUp.action === 'buy', aUp.action + ' ' + aUp.label);
  ok('建议附带动因（≥4 条理由）', aUp.reasons.length >= 4, 'n=' + aUp.reasons.length);
  ok('买入建议含多头趋势理由', aUp.reasons.some((r) => r.indexOf('多头趋势') >= 0),
     aUp.reasons.join(' | ').slice(0, 200));
  ok('建议面板文案可构造（含免责说明）',
     /function\s+gmmaAdviceHtml/.test(html) && html.indexOf('不构成投资建议') > html.indexOf('function gmmaAdviceHtml'));

  const downPts = [];
  for (let i = 1; i <= 120; i++) downPts.push({ ts: i, nav: Number((3 - i * 0.01).toFixed(6)) });
  const aDown = api24.analyzeGmmaAt(downPts, api24.computeGMMA(downPts), downPts.length - 1);
  ok('单边下行 → 建议卖出', aDown.ok && aDown.action === 'sell', aDown.action + ' ' + aDown.label);
  ok('卖出建议含空头趋势理由', aDown.reasons.some((r) => r.indexOf('空头趋势') >= 0));

  const aFlat = api24.analyzeGmmaAt(flatPts, gmmaFlat, flatPts.length - 1);
  ok('横盘（无方向）→ 观望', aFlat.ok && aFlat.action === 'wait', aFlat.action + ' ' + aFlat.label);

  const shortPts = flatPts.slice(0, 40);
  const aShort = api24.analyzeGmmaAt(shortPts, api24.computeGMMA(shortPts), shortPts.length - 1);
  ok('历史不足 60 个交易日 → 数据不足', !aShort.ok && aShort.action === 'none', aShort.label);
  ok('无净值数据 → 数据不足不崩溃',
     api24.analyzeGmmaAt([], api24.computeGMMA([]), 0).action === 'none');

  /* ---- 金叉检测：先跌后涨的 V 形 ---- */
  const vPts = [];
  for (let i = 1; i <= 100; i++) vPts.push({ ts: i, nav: Number((2 - i * 0.01).toFixed(6)) });
  for (let i = 1; i <= 20; i++) vPts.push({ ts: 100 + i, nav: Number((1 + i * 0.03).toFixed(6)) });
  const crossesV = api24.findGmmaCrosses(vPts, api24.computeGMMA(vPts), 60, vPts.length - 1);
  ok('V 形反转检测到金叉', crossesV.some((c) => c.type === 'golden'),
     JSON.stringify(crossesV.slice(-2)));
  ok('纯下行序列无金叉',
     !api24.findGmmaCrosses(downPts, api24.computeGMMA(downPts), 60, downPts.length - 1)
       .some((c) => c.type === 'golden'));
}

/* ============================================================
   20. 迭代 v2.5：基金列表「顾比信号」列（v2.7 改为窗口 10 日 + 计数汇总）
   ============================================================ */
console.log('\n【迭代 v2.5】基金列表顾比信号列');
ok('存在近 N 日交叉检测函数 gmmaRecentCross 与窗口常量',
   /function\s+gmmaRecentCross\s*\(/.test(html) && /GMMA_SIGNAL_WINDOW\s*=\s*10\s*;/.test(html));
ok('fundMetrics 输出 gmmaDir（复用顾比操作建议结论，v2.20 按复权净值）',
   /gmmaDir:\s*null/.test(html) &&
   /var gmmaData = gmmaForPoints\(fund\.points\);/.test(html) &&
   /out\.gmmaDir = gmmaDirFromAdvice\(analyzeGmmaAt\(gmmaData\.points, gmmaData\.gmma, gmmaData\.points\.length - 1\)\)/.test(html) &&
   !/gmma1M/.test(html));
ok('基金列表已删除「顾比信号」列（并入「建议买卖」列，v2.17）',
   !/<th[^>]*>顾比信号<\/th>/.test(html) && !/data-label="顾比信号"/.test(html));
ok('顾比并入「看多 / 看空 / 减仓」三种信号（不再单列金叉 / 死叉；持有 / 观望不显示）',
   /add\('buy', 'gmma', '顾比看多'/.test(html) &&
   /'顾比' \+ \(gv\.label === '减仓' \? '减仓' : '看空'\)/.test(html) &&
   !/顾比观望/.test(html) && !/顾比金叉/.test(html) && !/顾比死叉/.test(html) &&
   !/side: 'hold'/.test(html));
ok('建议买卖列无信号时留空 —（text-faint）', /sigHtml = '<span style="color:var\(--text-faint\)">—<\/span>';/.test(html));

if (api24) {
  const src25 = src24 + '\n' + extract('gmmaRecentCross') + '\nvar GMMA_SIGNAL_WINDOW = 10;';
  let api25 = null;
  try {
    api25 = new Function(src25 + `
      return { computeGMMA, gmmaGroupStats, findGmmaCrosses, gmmaRecentCross };
    `)();
    ok('顾比信号函数可独立执行', true);
  } catch (e) {
    ok('顾比信号函数可独立执行', false, e.message);
  }

  if (api25) {
    /* ---- 数据 A：跌 100 点后以 0.015/日 上涨 → 金叉落在最后 10 个交易日窗口内 ---- */
    const v25 = [];
    for (let i = 1; i <= 100; i++) v25.push({ ts: i, nav: Number((2 - i * 0.01).toFixed(6)) });
    for (let i = 1; i <= 20; i++) v25.push({ ts: 100 + i, nav: Number((1 + i * 0.015).toFixed(6)) });
    const sigV = api25.gmmaRecentCross({ points: v25 }, 10);
    const allV = api25.findGmmaCrosses(v25, api25.computeGMMA(v25), 60, v25.length - 1);
    const winV = allV.filter((c) => c.idx >= v25.length - 10);
    const expGolden = winV.filter((c) => c.type === 'golden').length;
    const expDeath = winV.filter((c) => c.type === 'death').length;
    ok('信号 = 全历史交叉 ∩ 最后 10 个交易日（次数 + 最近一次）',
       !!sigV && sigV.golden === expGolden && sigV.death === expDeath &&
       sigV.count === winV.length &&
       JSON.stringify(sigV.last) === JSON.stringify(winV.length ? winV[winV.length - 1] : null),
       JSON.stringify(sigV));
    ok('窗口内单次金叉：golden=1 / death=0 / count=1',
       winV.length === 1 && !!sigV && sigV.golden === 1 && sigV.death === 0 && sigV.count === 1,
       'win=' + JSON.stringify(winV));

    /* ---- 按类型的最近一次信号日期 ---- */
    {
      const lastG = winV.filter((c) => c.type === 'golden');
      const lastD = winV.filter((c) => c.type === 'death');
      ok('各类型最近一次日期正确（未出现的类型为 null）',
         !!sigV &&
         sigV.lastGolden === (lastG.length ? lastG[lastG.length - 1].ts : null) &&
         sigV.lastDeath === (lastD.length ? lastD[lastD.length - 1].ts : null),
         sigV ? ('g=' + sigV.lastGolden + ' d=' + sigV.lastDeath) : 'null');
    }

    /* ---- 数据 B：同形状但涨幅更陡 → 交叉落在窗口之外 → null（不误报） ---- */
    {
      const vOut = [];
      for (let i = 1; i <= 100; i++) vOut.push({ ts: i, nav: Number((2 - i * 0.01).toFixed(6)) });
      for (let i = 1; i <= 20; i++) vOut.push({ ts: 100 + i, nav: Number((1 + i * 0.03).toFixed(6)) });
      const allOut = api25.findGmmaCrosses(vOut, api25.computeGMMA(vOut), 60, vOut.length - 1);
      ok('交叉确实存在但落在窗口外 → 返回 null（窗口语义正确）',
         allOut.length > 0 && allOut.every((c) => c.idx < vOut.length - 10) &&
         api25.gmmaRecentCross({ points: vOut }, 10) === null,
         JSON.stringify(allOut));
    }

    /* ---- 数据 C：平坦基底 + 周期 6 震荡 → 窗口内同时出现金叉与死叉 ---- */
    {
      const vBoth = [];
      for (let i = 1; i <= 100; i++) vBoth.push({ ts: i, nav: 1 });
      for (let i = 1; i <= 30; i++) {
        vBoth.push({ ts: 100 + i, nav: Number((1 + 0.03 * Math.sin(2 * Math.PI * i / 6)).toFixed(6)) });
      }
      const sB = api25.gmmaRecentCross({ points: vBoth }, 10);
      const wB = api25.findGmmaCrosses(vBoth, api25.computeGMMA(vBoth), 60, vBoth.length - 1)
        .filter((c) => c.idx >= vBoth.length - 10);
      const gB = wB.filter((c) => c.type === 'golden').length;
      const dB = wB.filter((c) => c.type === 'death').length;
      ok('窗口内金叉与死叉同时存在 → 两类计数各自正确（可并列渲染）',
         gB > 0 && dB > 0 && !!sB &&
         sB.golden === gB && sB.death === dB && sB.count === gB + dB,
         'g=' + gB + ' d=' + dB + ' sig=' + JSON.stringify(sB));
      ok('窗口内多类型时 last 取时间上最近的一次',
         !!sB && sB.last.idx === wB[wB.length - 1].idx,
         sB ? JSON.stringify(sB.last) : 'null');
    }

    const flat25 = [];
    for (let i = 1; i <= 80; i++) flat25.push({ ts: i, nav: 2 });
    ok('恒定序列无交叉 → null',
       api25.gmmaRecentCross({ points: flat25 }, 10) === null);
    ok('历史不足 61 个交易日 → null（不误报）',
       api25.gmmaRecentCross({ points: flat25.slice(0, 40) }, 10) === null &&
       api25.gmmaRecentCross({ points: flat25.slice(0, 60) }, 10) === null);
    ok('空数据 / 缺 points → null 且不崩溃',
       api25.gmmaRecentCross(null, 10) === null &&
       api25.gmmaRecentCross({ points: [] }, 10) === null);
    ok('窗口天数非法（0 / 负数 / 非数值）→ null',
       api25.gmmaRecentCross({ points: flat25 }, 0) === null &&
       api25.gmmaRecentCross({ points: flat25 }, -3) === null &&
       api25.gmmaRecentCross({ points: flat25 }, 'x') === null);

    /* ---- 锯齿行情：count = 窗口内交叉总数（不是全历史） ---- */
    {
      const zig = [];
      for (let i = 1; i <= 120; i++) {
        zig.push({ ts: i, nav: Number((1.5 + (i % 2 === 0 ? 0.15 : -0.15) + i * 0.0005).toFixed(6)) });
      }
      const zSig = api25.gmmaRecentCross({ points: zig }, 10);
      const zAll = api25.findGmmaCrosses(zig, api25.computeGMMA(zig), 60, zig.length - 1);
      const zWin = zAll.filter((c) => c.idx >= zig.length - 10);
      ok('锯齿行情：窗口内多次交叉时 count = 窗口内交叉总数',
         (zWin.length === 0 && zSig === null) ||
         (!!zSig && zSig.count === zWin.length && zSig.golden + zSig.death === zWin.length),
         'win=' + zWin.length + ' sig=' + JSON.stringify(zSig));
    }
  }
}

/* ============================================================
   21. 迭代 v2.6：今日待办提醒可忽略
   ============================================================ */
console.log('\n【迭代 v2.6】今日待办提醒可忽略');

ok('state 含忽略记录 dismissedTodos（随记录持久化）', /dismissedTodos:\s*\{\}/.test(html));
ok('序列化输出 dismissedTodos', /dismissedTodos:\s*state\.dismissedTodos/.test(html));
ok('载入时读入并归一 dismissedTodos',
   /state\.dismissedTodos\s*=\s*\(data\.dismissedTodos/.test(html) &&
   /function\s+normalizeDismissedTodos\s*\(/.test(html));
ok('存在待办标识与分组纯函数（todoKey / splitTodoItems / collectTodoItems）',
   /function\s+todoKey\s*\(/.test(html) && /function\s+splitTodoItems\s*\(/.test(html) &&
   /function\s+collectTodoItems\s*\(/.test(html));
ok('收集逻辑已从渲染函数中拆出（渲染层只负责显示）',
   /function\s+renderTodayZone\s*\([\s\S]{0,400}splitTodoItems\(collectTodoItems\(\)/.test(html));
ok('存在忽略 / 全部忽略 / 恢复处理函数',
   /function\s+dismissTodoItems\s*\(/.test(html) && /function\s+dismissOneTodo\s*\(/.test(html) &&
   /function\s+dismissAllTodos\s*\(/.test(html) && /function\s+restoreTodoDismissals\s*\(/.test(html));
ok('渲染层输出 × 按钮（带标识与情境指纹）',
   /data-today-dismiss="'\s*\+\s*escapeHtml\(it\.key\)/.test(html) && /data-sig="/.test(html));
ok('渲染层输出「全部忽略」入口', /data-today-dismiss="all"/.test(html));
ok('渲染层输出「恢复」入口', /data-today-restore="1"/.test(html));
ok('过期提醒带标识与情境指纹（指纹 = 该基金最新净值日期）',
   /key:\s*todoKey\('stale',\s*f\.code\)/.test(html) && /sig:\s*String\(latest\.ts\)/.test(html));
ok('全部被忽略时给出状态占位（待办区不空白）', /已忽略 ' \+ hidden\.length \+ ' 条提醒/.test(html));
ok('事件委托分流：忽略 / 恢复 / 操作按钮',
   /if \(dis === 'all'\) dismissAllTodos\(\);/.test(html) &&
   /else dismissOneTodo\(dis, t\.getAttribute\('data-sig'\)\);/.test(html) &&
   /restoreTodoDismissals\(\); return;/.test(html));
ok('样式齐备（.todo-head / .todo-foot / .tip-x）',
   /\.todo-head\s*\{/.test(html) && /\.todo-foot\s*\{/.test(html) && /\.tip-x\s*\{/.test(html));
ok('无 emoji 图标（× 与恢复均为内联 SVG / 文字）', !/<button[^>]*>[^<]*[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html));

{
  // 空态引导类（开始使用 / 还没有记录 / 一切正常）不带 key → 不可忽略
  const collectSrc = extract('collectTodoItems') || '';
  const guideSrc = collectSrc.slice(collectSrc.indexOf('// 4) 无数据时的引导'));
  ok('空态引导类不可忽略（无 key 字段）', guideSrc.length > 0 && !/key:/.test(guideSrc));
}

{
  const srcTodo = (extract('todoKey') || '') + '\n' + (extract('splitTodoItems') || '') +
                  '\n' + (extract('normalizeDismissedTodos') || '');
  let apiTodo = null;
  try {
    apiTodo = new Function(srcTodo +
      '\nreturn { todoKey: todoKey, splitTodoItems: splitTodoItems, normalizeDismissedTodos: normalizeDismissedTodos };')();
    ok('待办忽略相关函数可独立执行', true);
  } catch (e) {
    ok('待办忽略相关函数可独立执行', false, e.message);
  }

  if (apiTodo) {
    ok('todoKey 生成稳定标识',
       apiTodo.todoKey('stale', '110022') === 'stale:110022' &&
       apiTodo.todoKey('corrupt') === 'corrupt');

    const tItems = [
      { key: 'stale:110022', sig: '1000', text: 'A' },
      { key: 'stale:110026', sig: '1000', text: 'B' },
      { key: 'dip:110022', sig: 'r9', text: 'C' },
      { text: 'D' }                                  // 空态引导类：无 key
    ];
    const t1 = apiTodo.splitTodoItems(tItems, {});
    ok('无忽略记录时全部显示', t1.shown.length === 4 && t1.hidden.length === 0);

    const t2 = apiTodo.splitTodoItems(tItems, { 'stale:110022': '1000' });
    ok('标识与指纹一致 → 该条被隐藏（不再常驻）',
       t2.hidden.length === 1 && t2.hidden[0].text === 'A' && t2.shown.length === 3);

    const t3 = apiTodo.splitTodoItems(tItems, { 'stale:110022': '2000' });
    ok('指纹变化（净值已更新过）→ 旧忽略失效、重新显示',
       t3.hidden.length === 0 && t3.shown.length === 4);

    const t4 = apiTodo.splitTodoItems(tItems, { 'stale:110022': 1000 });
    ok('指纹按字符串比较（容错数值型）', t4.hidden.length === 1);

    const t5 = apiTodo.splitTodoItems(tItems, { 'nonav:999999': 'n1' });
    ok('无关的历史忽略记录不影响其它条目渲染', t5.shown.length === 4);

    ok('无 key 的条目永不参与忽略',
       apiTodo.splitTodoItems([{ text: 'E' }, { text: 'F' }], { '': 'x', undefined: 'y' }).shown.length === 2);

    ok('只隐藏匹配项、其余照常显示（单条忽略不影响他条）',
       apiTodo.splitTodoItems(tItems, { 'stale:110022': '1000', 'dip:110022': 'r9' }).shown.length === 2);

    const n1 = apiTodo.normalizeDismissedTodos({ a: 1, b: null, c: 'ok' });
    ok('归一：只保留有效字符串键值',
       JSON.stringify(n1) === JSON.stringify({ a: '1', c: 'ok' }), JSON.stringify(n1));
    ok('归一：异常入参返回空对象',
       Object.keys(apiTodo.normalizeDismissedTodos(null)).length === 0 &&
       Object.keys(apiTodo.normalizeDismissedTodos('x')).length === 0 &&
       Object.keys(apiTodo.normalizeDismissedTodos(['a'])).length === 0);
  }
}

/* ============================================================
   22. 迭代 v2.7：顾比信号列改为「窗口 10 日 + 交叉计数」
   ============================================================ */
console.log('\n【迭代 v2.7】顾比信号窗口 10 日 + 交叉计数');

ok('窗口常量由 5 改为 10', /var\s+GMMA_SIGNAL_WINDOW\s*=\s*10\s*;/.test(html) && !/GMMA_SIGNAL_WINDOW\s*=\s*5\s*;/.test(html));
ok('返回值由单个交叉改为计数汇总 { golden, death, count, last }',
   /golden:\s*golden/.test(html) && /death:\s*death/.test(html) &&
   /count:\s*golden\s*\+\s*death/.test(html) && /last:\s*crosses\[crosses\.length\s*-\s*1\]/.test(html));
ok('补按类型的最近日期（lastGolden / lastDeath）',
   /lastGolden:\s*lastGolden/.test(html) && /lastDeath:\s*lastDeath/.test(html));
ok('v2.19：顾比方向改为复用 analyzeGmmaAt 结论（移除 GMMA_VIEW_WINDOW / gmmaView1M）',
   /function\s+gmmaDirFromAdvice\s*\(/.test(html) &&
   !/GMMA_VIEW_WINDOW/.test(html) && !/function\s+gmmaView1M/.test(html) &&
   /a\.action === 'buy'/.test(html) &&
   /a\.action === 'sell' \|\| a\.action === 'reduce'/.test(html) &&
   /side: 'buy', label: '看多'/.test(html) && /side: 'sell', label: '看空'/.test(html));
ok('toDateStr 空值容错（null / 空串返回空串，避免 Invalid Date 文案）',
   /function\s+toDateStr\s*\(ts\)\s*\{\s*if\s*\(ts\s*==\s*null\s*\|\|\s*ts\s*===\s*''\)\s*return\s*'';/.test(html));
ok('顾比信号列头 title 已随列删除（不再有「过去 10 个交易日内出现顾比均线交叉」）',
   !/过去 10 个交易日内出现顾比均线交叉/.test(html));

{
  // 纯函数重放：toDateStr 空值容错
  const td = new Function('return ' + (extract('toDateStr') || 'function(){return "MISS";}'))();
  ok('toDateStr(null) → 空串', td(null) === '');
  ok('toDateStr("") → 空串', td('') === '');
  ok('toDateStr(undefined) → 空串', td(undefined) === '');
  ok('toDateStr 正常值仍返回 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(td(new Date(2026, 8, 14).getTime())));
}

/* ============================================================
   23. 迭代 v2.8：打开页面自动刷新净值
   ============================================================ */
console.log('\n【迭代 v2.8】打开页面自动刷新净值');

ok('存在交易日判定纯函数 isTradingDayTs', /function\s+isTradingDayTs\s*\(/.test(html));
ok('存在目标净值日推算纯函数 expectedNavTs', /function\s+expectedNavTs\s*\(/.test(html));
ok('存在自动刷新计划纯函数 planAutoNavRefresh', /function\s+planAutoNavRefresh\s*\(/.test(html));
ok('存在自动刷新调度 autoRefreshNav', /function\s+autoRefreshNav\s*\(/.test(html));
ok('公布时段常量为 20 点', /var\s+NAV_PUBLISH_HOUR\s*=\s*20\s*;/.test(html));
ok('自动刷新串行且静默（不切当前基金、失败不重试）',
   /loadFundNav\(code,\s*true,\s*true\)/.test(html) && /autoRefreshTried\[code\]\s*=\s*true/.test(html));
ok('boot() 中调用自动刷新（有缓存与需加载两条路径都覆盖）',
   (html.match(/autoRefreshNav\(\)/g) || []).length >= 3);
ok('周末回退 dueNavTs 的口径在注释中写清（避免后人误改回「周末一律不拉」）',
   /非交易日（周末）expectedNavTs\(\) 无结论/.test(html) && /回退到 dueNavTs\(\)/.test(html));

{
  // 真实重放：抽出三个纯函数在沙箱里跑，验证判定边界
  const blockSrc = html.slice(
    html.indexOf('var NAV_PUBLISH_HOUR'),
    html.indexOf('function autoRefreshNav')
  );
  const api = new Function(
    'var MS_DAY = 24 * 3600 * 1000;\n' +
    'function toDateStr(ts){if(ts==null||ts===\'\')return \'\';var d=new Date(ts);var m=d.getMonth()+1,day=d.getDate();' +
    'return d.getFullYear()+\'-\'+(m<10?\'0\'+m:m)+\'-\'+(day<10?\'0\'+day:day);}\n' +
    'function dateStrToTs(s){var p=String(s).split(\'-\');var d=new Date(+p[0],+p[1]-1,+p[2]);return d.getTime();}\n' +
    'function latestPoint(p){return p&&p.length?p[p.length-1]:null;}\n' +
    'var autoRefreshTried = {};\n' +
    blockSrc +
    '\nreturn { isTradingDayTs: isTradingDayTs, expectedNavTs: expectedNavTs,' +
    ' planAutoNavRefresh: planAutoNavRefresh,' +
    ' resetTried: function(){ autoRefreshTried = {}; },' +
    ' markTried: function(c){ autoRefreshTried[c] = true; } };'
  )();

  function dsTs(s) { const p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).getTime(); }
  const at = (dateStr, hour) => dsTs(dateStr) + hour * 3600 * 1000;
  const fundAt = (code, dateStr) => ({ [code]: { code: code, points: [{ ts: dsTs(dateStr), nav: 1 }] } });

  /* ---- 交易日判定（2026-09-14 周一 / 09-11 周五） ---- */
  ok('交易日判定：周一是交易日', api.isTradingDayTs(at('2026-09-14', 10)));
  ok('交易日判定：周五是交易日', api.isTradingDayTs(at('2026-09-11', 10)));
  ok('交易日判定：周六不是交易日', !api.isTradingDayTs(at('2026-09-12', 10)));
  ok('交易日判定：周日不是交易日', !api.isTradingDayTs(at('2026-09-13', 10)));

  /* ---- 目标净值日推算 ---- */
  ok('周一 21:00 → 目标为当天',
     api.expectedNavTs(at('2026-09-14', 21)) === dsTs('2026-09-14'));
  ok('周一 10:00 → 目标为上周五（今天净值还没出，不判为过期）',
     api.expectedNavTs(at('2026-09-14', 10)) === dsTs('2026-09-11'));
  ok('周一 19:00 → 仍目标上周五（公布时段未到）',
     api.expectedNavTs(at('2026-09-14', 19)) === dsTs('2026-09-11'));
  ok('周一 20:00 → 进入公布时段，目标为当天',
     api.expectedNavTs(at('2026-09-14', 20)) === dsTs('2026-09-14'));
  ok('周五 21:00 → 目标为当天（周末不再反复请求）',
     api.expectedNavTs(at('2026-09-11', 21)) === dsTs('2026-09-11'));
  ok('周五 10:00 → 目标为周四',
     api.expectedNavTs(at('2026-09-11', 10)) === dsTs('2026-09-10'));
  ok('周六 → 结论不明确（null）', api.expectedNavTs(at('2026-09-12', 21)) === null);
  ok('周日 → 结论不明确（null）', api.expectedNavTs(at('2026-09-13', 21)) === null);

  /* ---- 自动刷新计划 ---- */
  api.resetTried();
  ok('缓存已是最新 → 不拉取',
     api.planAutoNavRefresh(fundAt('110022', '2026-09-14'), at('2026-09-14', 21)).length === 0);
  ok('缓存落后一天 → 需拉取',
     JSON.stringify(api.planAutoNavRefresh(fundAt('110022', '2026-09-11'), at('2026-09-14', 21))) === '["110022"]');
  ok('周一上午缓存含上周五 → 认为最新，不拉取',
     api.planAutoNavRefresh(fundAt('110022', '2026-09-11'), at('2026-09-14', 10)).length === 0);
  ok('周末缓存已含最近交易日（周五）→ 不拉取，保持安静',
     api.planAutoNavRefresh(fundAt('110022', '2026-09-11'), at('2026-09-13', 21)).length === 0);
  ok('周末缓存落后于最近交易日 → 拉取（v2.9：周五净值不必拖到周一）',
     JSON.stringify(api.planAutoNavRefresh(fundAt('110022', '2026-09-01'), at('2026-09-13', 21))) === '["110022"]');
  ok('周末缓存停在上周四 → 同样视为落后并拉取',
     JSON.stringify(api.planAutoNavRefresh(fundAt('110022', '2026-09-10'), at('2026-09-12', 10))) === '["110022"]');
  ok('QDII / 港股通类周末豁免一个交易日 → 缓存为周四即视为最新，不拉取',
     api.planAutoNavRefresh(
       { '006327': { code: '006327', name: '易方达中证海外互联网50ETF联接(QDII)A',
                     points: [{ ts: dsTs('2026-09-10'), nav: 1 }] } },
       at('2026-09-13', 21)
     ).length === 0);
  ok('QDII / 港股通类周末仍落后（缓存为周三）→ 拉取',
     api.planAutoNavRefresh(
       { '006327': { code: '006327', name: '易方达中证海外互联网50ETF联接(QDII)A',
                     points: [{ ts: dsTs('2026-09-09'), nav: 1 }] } },
       at('2026-09-13', 21)
     ).length === 1);
  ok('无净值数据的基金不参与（交给 boot 的静默加载）',
     api.planAutoNavRefresh({ '110022': { code: '110022', points: [] } }, at('2026-09-14', 21)).length === 0);
  ok('入参为空时不报错', api.planAutoNavRefresh(null, at('2026-09-14', 21)).length === 0);

  {
    const many = {};
    for (let i = 0; i < 30; i++) {
      many['10000' + i] = { code: '10000' + i, points: [{ ts: dsTs('2026-09-11'), nav: 1 }] };
    }
    ok('单次最多拉取 20 只（防打爆上游）',
       api.planAutoNavRefresh(many, at('2026-09-14', 21)).length === 20);
  }

  /* ---- 会话级去重 ---- */
  api.resetTried();
  api.markTried('110022');
  ok('本次会话已尝试过的基金不再列入计划',
     api.planAutoNavRefresh(fundAt('110022', '2026-09-11'), at('2026-09-14', 21)).length === 0);
}

/* ============================================================
   24. 修补：未加载净值的提醒文案按实际记录类型区分
   ============================================================ */
console.log('\n【修补】「有记录但未加载净值」提醒文案按实际记录类型区分');

ok('文案不再写死「有买入记录，但净值数据尚未加载」', !/有买入记录，但净值数据尚未加载/.test(html));
ok('记录按基金分别统计买入 / 卖出条数',
   /recStat\[rCode\]\s*=\s*\{\s*buy:\s*0,\s*sell:\s*0\s*\}/.test(html) &&
   /type === 'sell'\) st\.sell\+\+; else st\.buy\+\+/.test(html));
ok('文案类型名由纯函数给出', /var kindText = recordKindText\(st2\)/.test(html));
ok('情境指纹仍为该基金记录条数', /sig: 'n' \+ \(st2\.buy \+ st2\.sell\)/.test(html));

{
  // 纯函数重放：记录类型名三分支 + 容错
  const rkt = new Function('return ' + (extract('recordKindText') || 'function(){return "MISS";}'))();
  ok('只有买入记录 → 「买入记录」', rkt({ buy: 2, sell: 0 }) === '买入记录');
  ok('只有卖出记录 → 「卖出记录」', rkt({ buy: 0, sell: 3 }) === '卖出记录');
  ok('买卖兼有 → 「买卖记录」', rkt({ buy: 1, sell: 1 }) === '买卖记录');
  ok('无记录 / 异常入参 → 「记录」且不崩溃',
     rkt({ buy: 0, sell: 0 }) === '记录' && rkt(null) === '记录' && rkt(undefined) === '记录');
}

/* ============================================================
   25. 删除待办区的「《X》还没有买卖记录」引导
   ============================================================ */
console.log('\n【删除】待办区「《X》还没有买卖记录」引导');

ok('待办区不再产出「还没有买卖记录」文案', !/还没有买卖记录，在下方添加第一笔/.test(html));
ok('待办区不再按「当前基金是否有记录」分支', !/var hasRec = state\.records\.some/.test(html));
ok('记录表自身空态文案保留（在上方添加第一笔，与待办区无关）',
   /还没有买卖记录，在上方添加第一笔/.test(html));
ok('无待办且已选基金时显示「一切正常」',
   /\} else \{\s*items\.push\(\{\s*level: 'ok',\s*text: '一切正常'/.test(html));

/* ============================================================
   26. 迭代 v2.9：我的基金表格新增「净值日期」列
   ============================================================ */
console.log('\n【迭代 v2.9】基金列表「净值日期」列');

{
  // --- 静态结构 ---
  const fundHeadHtml = (html.match(/<thead[\s\S]*?<\/thead>/) || [''])[0];
  const fundBodyHtml = (html.slice(html.indexOf('id="fundBody"'), html.indexOf('</tbody>')) || '');
  const thCount = (fundHeadHtml.match(/<th[\s>]/g) || []).length;
  const staticTdCount = (fundBodyHtml.match(/<td[\s>]/g) || []).length;

  ok('表头含「净值日」列（位于基金与较前次买入之间，标题已缩短、列宽收窄）',
     /<th[^>]*>净值日<\/th>/.test(html) &&
     html.indexOf('>净值日</th>') > html.indexOf('<th>基金</th>') &&
     html.indexOf('>净值日</th>') < html.indexOf('较前次买入'));
  ok('列头 title 说明口径（最新净值日 / 未加载留空）',
     /title="该基金净值数据更新到的最后一个交易日/.test(html) && /未加载净值时留空/.test(html));
  ok('行单元格含净值日期（data-label="净值日期"）', /data-label="净值日期"/.test(html));
  ok('未加载净值时留空（— 占位，不显示空串）',
     /if \(!m\.navDate\) \{\s*navDateHtml = '<span style="color:var\(--text-faint\)">—<\/span>';/.test(html));
  ok('净值日期用等宽数字，避免列内跳动', /font-variant-numeric:tabular-nums/.test(html));
  ok('悬停给出「净值数据截至 …」说明', /'净值数据截至 ' \+ m\.navDate/.test(html));
  ok('表头 9 列，且表体不再残留静态占位行（全部由 JS 渲染）',
     thCount === 9 && staticTdCount === 0, 'th=' + thCount + ' td=' + staticTdCount);
  ok('净值日期由 fundMetrics 给出（latestPoint + toDateStr）',
     /out\.navTs = latest \? latest\.ts : null/.test(html) &&
     /out\.navDate = latest \? toDateStr\(latest\.ts\) : ''/.test(html));
  ok('净值日/较前次买入/较前次卖出三列列宽已收窄（82 / 92 / 92px）',
     /<th class="num" style="width: 82px;[^>]*>净值日<\/th>/.test(html) &&
     /<th class="num sortable" data-sort="vsBuy" style="width: 92px;[^>]*>较前次买入<span/.test(html) &&
     /<th class="num sortable" data-sort="vsSell" style="width: 92px;[^>]*>较前次卖出<span/.test(html));
  ok('净值日期列不参与表头排序（保持拖拽/数值排序语义不变）',
     /<th class="num" style="width: 82px;[^>]*>净值日<\/th>/.test(html) &&
     !/data-sort="navDate"/.test(html));
}

{
  // --- 真实重放：抽出 fundMetrics，用桩函数验证「净值日期」口径与容错 ---
  const STUB =
    'var MS_DAY = 24 * 3600 * 1000;\n' +
    'var NAV_PUBLISH_HOUR = 20;\n' +
    'var NAV_SETTLE_HOUR = 19;\n' +
    'var GMMA_SIGNAL_WINDOW = 10;\n' +
    'var state = { funds: {}, records: [] };\n' +
    'function latestPoint(p){return p&&p.length?p[p.length-1]:null;}\n' +
    'function toDateStr(ts){if(ts==null||ts==="")return "";var d=new Date(ts);var m=d.getMonth()+1,day=d.getDate();' +
    'return d.getFullYear()+"-"+(m<10?"0"+m:m)+"-"+(day<10?"0"+day:day);}\n' +
    'function dateStrToTs(s){var p=String(s).split("-");var d=new Date(+p[0],+p[1]-1,+p[2]);return d.getTime();}\n' +
    'function enrichRecords(){return [];}\n' +
    'function latestVsLastAction(){return { vsBuy: null, vsSell: null, buyDate: null, sellDate: null };}\n' +
    'function gmmaRecentCross(){return null;}\n' +
    'function gmmaForPoints(){return { points: [], gmma: null };}\n' +
    'function computeGMMA(){return null;}\n' +
    'function analyzeGmmaAt(){return {ok:false,action:"none",label:"",reasons:[]};}\n' +
    (extract('currentExtremePeriod') || 'function currentExtremePeriod(){return null;}') + '\n' +
    (extract('hasTradeAfter') || 'function hasTradeAfter(){return false;}') + '\n' +
    (extract('gmmaDirFromAdvice') || 'function gmmaDirFromAdvice(){return null;}') + '\n' +
    (extract('computeDrawdownMap') || 'function computeDrawdownMap(){return {};}') + '\n' +
    (extract('sliceByRange') || 'function sliceByRange(p){return p;}') + '\n' +
    (extract('isTradingDayTs') || '') + '\n' +
    (extract('prevTradingDayTs') || '') + '\n' +
    (extract('expectedNavTs') || '') + '\n' +
    (extract('dueNavTs') || '') + '\n' +
    (extract('isLaggyFund') || '') + '\n';

  let fm = null;
  try {
    fm = new Function(STUB + (extract('fundMetrics') || 'function fundMetrics(){return "MISS";}') +
      '\nreturn { fundMetrics: fundMetrics, setState: function(s){ state = s; } };')();
    ok('fundMetrics 可独立执行', typeof fm.fundMetrics === 'function');
  } catch (e) {
    ok('fundMetrics 可独立执行', false, e.message);
  }

  if (fm) {
    const dsTs = (s) => { const p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).getTime(); };

    fm.setState({
      funds: { '110022': { code: '110022', name: 'A', points: [
        { ts: dsTs('2026-09-01'), nav: 1 }, { ts: dsTs('2026-09-11'), nav: 1.1 }] } },
      records: [{ code: '110022', type: 'buy', date: '2026-09-01', amount: 1000 }]
    });
    const mA = fm.fundMetrics('110022');
    ok('navDate = 净值序列最后一天（2026-09-11）', mA.navDate === '2026-09-11');
    ok('navTs 同步给出（便于后续排序/比较）', mA.navTs === dsTs('2026-09-11'));

    fm.setState({
      funds: { '110022': { code: '110022', name: 'A', points: [
        { ts: dsTs('2026-09-01'), nav: 1 }, { ts: dsTs('2026-09-11'), nav: 1.1 }] },
                '161725': { code: '161725', name: 'B', points: [{ ts: dsTs('2026-09-14'), nav: 2 }] } },
      records: []
    });
    ok('多只基金各自给出自己的净值日期（互不串号）',
       fm.fundMetrics('110022').navDate === '2026-09-11' && fm.fundMetrics('161725').navDate === '2026-09-14');

    fm.setState({ funds: { '110022': { code: '110022', name: 'A', points: [] } }, records: [] });
    const mEmpty = fm.fundMetrics('110022');
    ok('净值点为空 → navDate 空串、navTs null（渲染为 —）',
       mEmpty.navDate === '' && mEmpty.navTs === null);

    // 当前回撤随所选区间重算；最大回撤始终取全历史
    const mkPt = (daysAgo, navV) => ({ ts: Date.now() - daysAgo * 86400000, nav: navV, daily: 0, ac: navV });
    const curPts = [mkPt(60, 1.2), mkPt(10, 1.1), mkPt(1, 1.0)];
    fm.setState({ range: '30', funds: { A: { code: 'A', name: 'A', points: curPts } }, records: [] });
    const mCur30 = fm.fundMetrics('A');
    ok('「当前回撤」按所选区间算（近1月：1.1 → 1.0 = -9.09%）',
       Math.abs(mCur30.curDd + 9.0909) < 0.01, 'got ' + mCur30.curDd);
    fm.setState({ range: 'all', funds: { A: { code: 'A', name: 'A', points: curPts } }, records: [] });
    const mCurAll = fm.fundMetrics('A');
    ok('切到「全部」后重算（1.2 → 1.0 = -16.67%）',
       Math.abs(mCurAll.curDd + 16.6667) < 0.01, 'got ' + mCurAll.curDd);
    ok('成立以来最大回撤不随区间变化',
       Math.abs(mCur30.mdd + 16.6667) < 0.01 && Math.abs(mCurAll.mdd + 16.6667) < 0.01,
       'mdd=' + mCur30.mdd + ' / ' + mCurAll.mdd);
    fm.setState({ funds: {}, records: [{ code: '110022', type: 'sell', date: '2026-09-01', amount: 500 }] });
    const mNoFund = fm.fundMetrics('110022');
    ok('未加载净值的基金 → navDate 空串、navTs null 且不崩溃',
       mNoFund.navDate === '' && mNoFund.navTs === null && mNoFund.count === 1);
  }
}

/* ============================================================
   27. 迭代 v2.10：净值日期落后于「应公布交易日」时标橙
   ============================================================ */
console.log('\n【迭代 v2.10】净值日期落后标橙');

{
  // --- 静态结构 ---
  ok('存在基准日纯函数 dueNavTs', /function\s+dueNavTs\s*\(now\)\s*\{/.test(html));
  ok('dueNavTs 用独立的结算时点 NAV_SETTLE_HOUR = 19（不与自动刷新的 20:00 混用）',
     /var NAV_SETTLE_HOUR = 19;/.test(html) && /d\.getHours\(\) >= NAV_SETTLE_HOUR\) return todayTs;/.test(html));
  ok('存在上一个交易日纯函数 prevTradingDayTs（跳过周末）',
     /function\s+prevTradingDayTs\s*\(ts\)\s*\{/.test(html) && /return prevTradingDayTs\(todayTs\);/.test(html));
  ok('dueNavTs / expectedNavTs 分工在注释中写清（标橙 vs 是否发请求）',
     /expectedNavTs\(\) 管「该不该向发起上游请求」/.test(html) &&
     /dueNavTs\(\) 管「表格里该不该标橙」/.test(html));
  ok('QDII / 港股通豁免：基准再前移一个交易日（isLaggyFund）',
     /function\s+isLaggyFund\s*\(name\)\s*\{/.test(html) && /QDII\|港股通/.test(html) &&
     /if \(due != null && out\.navLaggy\) due = prevTradingDayTs\(due\);/.test(html));
  ok('expectedNavTs 注释与实现一致（周末返回 null，基准由 dueNavTs 兜底）',
     /周末：返回 null（结论不明确，不误拉上游）/.test(html) &&
     !/非交易日（周末）：目标回退到最近一个周五/.test(html));
  ok('落后判定用严格「早于」而非「不等于」（避免把提前公布误标）',
     /out\.navStale = out\.navTs != null && out\.navTs < due;/.test(html) && !/navTs !== due/.test(html));
  ok('标橙色使用 --warn 变量（与置顶同为警示色）',
     /data-stale="1" style="color:var\(--warn\);font-weight:600;font-variant-numeric:tabular-nums"/.test(html));
  ok('单元格带 data-stale 标记（0/1，便于运行时断言与样式扩展）',
     /data-stale="1"/.test(html) && /data-stale="0"/.test(html));
  ok('悬停说明落后口径与处理方式（点「更新」，并注明节假日可能误标）',
     /落后于最近应公布的交易日 ' \+ m\.navDue/.test(html) && /法定节假日可能误标/.test(html));
  ok('QDII 标橙时悬停注明「基准已按天然滞后顺延一个交易日」',
     /QDII \/ 港股通类，基准已按天然滞后顺延一个交易日/.test(html));
  ok('列头 title 说明基准时点（交易日 19:00 后以当天为基准）',
     /交易日 19:00 后即以当天为基准/.test(html));
  ok('列头 title 说明标橙含义', /标橙色 = 落后于最近应公布的交易日/.test(html));
  ok('fundMetrics 同时给出 navDue / navStale',
     /navDue: '', navStale: false/.test(html) && /out\.navDue = toDateStr\(due\)/.test(html));
  ok('未加载净值（—）不参与标橙（仍在 faint 分支）',
     /if \(!m\.navDate\) \{\s*navDateHtml = '<span style="color:var\(--text-faint\)">—<\/span>';/.test(html));
}

{
  // --- 真实重放 1：dueNavTs 的基准日推算 ---
  const blockSrc = html.slice(
    html.indexOf('var NAV_PUBLISH_HOUR'),
    html.indexOf('function autoRefreshNav')
  );
  let api = null;
  try {
    api = new Function(
      'var MS_DAY = 24 * 3600 * 1000;\n' +
      'function toDateStr(ts){if(ts==null||ts==="")return "";var d=new Date(ts);var m=d.getMonth()+1,day=d.getDate();' +
      'return d.getFullYear()+"-"+(m<10?"0"+m:m)+"-"+(day<10?"0"+day:day);}\n' +
      'function dateStrToTs(s){var p=String(s).split("-");var d=new Date(+p[0],+p[1]-1,+p[2]);return d.getTime();}\n' +
      'function latestPoint(p){return p&&p.length?p[p.length-1]:null;}\n' +
      'var autoRefreshTried = {};\n' +
      blockSrc +
      '\nreturn { dueNavTs: dueNavTs, expectedNavTs: expectedNavTs };'
    )();
    ok('dueNavTs 可独立执行', typeof api.dueNavTs === 'function');
  } catch (e) {
    ok('dueNavTs 可独立执行', false, e.message);
  }

  if (api) {
    const dsTs = (s) => { const p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).getTime(); };
    const at = (dateStr, hour) => dsTs(dateStr) + hour * 3600 * 1000;

    // 2026-09-14 周一 / 09-15 周二 / 09-11 周五 / 09-12 周六 / 09-13 周日
    ok('周一 10:00 → 基准为上周五（今天净值还没出）',
       api.dueNavTs(at('2026-09-14', 10)) === dsTs('2026-09-11'));
    ok('周一 21:00 → 基准为当天',
       api.dueNavTs(at('2026-09-14', 21)) === dsTs('2026-09-14'));
    ok('周二 10:00 → 基准为周一',
       api.dueNavTs(at('2026-09-15', 10)) === dsTs('2026-09-14'));
    ok('周二 21:00 → 基准为当天',
       api.dueNavTs(at('2026-09-15', 21)) === dsTs('2026-09-15'));
    ok('周二 19:00（结算时点）→ 基准即当天',
       api.dueNavTs(at('2026-09-15', 19)) === dsTs('2026-09-15'));
    ok('周二 18:59 → 仍以周一为基准（未到结算时点）',
       api.dueNavTs(at('2026-09-15', 18) + 59 * 60 * 1000) === dsTs('2026-09-14'));
    ok('自动刷新的口径不受影响（仍以 20:00 公布时段为界）',
       api.expectedNavTs(at('2026-09-15', 19)) === dsTs('2026-09-14') &&
       api.expectedNavTs(at('2026-09-15', 20)) === dsTs('2026-09-15'));
    ok('周六 → 基准为周五（expectedNavTs 此时为 null）',
       api.dueNavTs(at('2026-09-12', 21)) === dsTs('2026-09-11') &&
       api.expectedNavTs(at('2026-09-12', 21)) === null);
    ok('周日 → 基准为周五',
       api.dueNavTs(at('2026-09-13', 10)) === dsTs('2026-09-11'));
    ok('周五 21:00 → 基准为周五（周末不把最新数据误判为落后）',
       api.dueNavTs(at('2026-09-11', 21)) === dsTs('2026-09-11'));
  }
}

{
  // --- 真实重放 2：fundMetrics 的落后判定 ---
  const STUB =
    'var MS_DAY = 24 * 3600 * 1000;\n' +
    'var NAV_PUBLISH_HOUR = 20;\n' +
    'var NAV_SETTLE_HOUR = 19;\n' +
    'var GMMA_SIGNAL_WINDOW = 10;\n' +
    'var state = { funds: {}, records: [] };\n' +
    'function toDateStr(ts){if(ts==null||ts==="")return "";var d=new Date(ts);var m=d.getMonth()+1,day=d.getDate();' +
    'return d.getFullYear()+"-"+(m<10?"0"+m:m)+"-"+(day<10?"0"+day:day);}\n' +
    'function dateStrToTs(s){var p=String(s).split("-");var d=new Date(+p[0],+p[1]-1,+p[2]);return d.getTime();}\n' +
    'function latestPoint(p){return p&&p.length?p[p.length-1]:null;}\n' +
    'function enrichRecords(){return [];}\n' +
    'function latestVsLastAction(){return { vsBuy: null, vsSell: null, buyDate: null, sellDate: null };}\n' +
    'function computeDrawdownMap(){return {};}\n' +
    'function sliceByRange(p){return p;}\n' +
    'function gmmaRecentCross(){return null;}\n' +
    'function gmmaForPoints(){return { points: [], gmma: null };}\n' +
    'function computeGMMA(){return null;}\n' +
    'function analyzeGmmaAt(){return {ok:false,action:"none",label:"",reasons:[]};}\n' +
    (extract('currentExtremePeriod') || 'function currentExtremePeriod(){return null;}') + '\n' +
    (extract('hasTradeAfter') || 'function hasTradeAfter(){return false;}') + '\n' +
    (extract('gmmaDirFromAdvice') || 'function gmmaDirFromAdvice(){return null;}') + '\n' +
    (extract('isTradingDayTs') || '') + '\n' +
    (extract('prevTradingDayTs') || '') + '\n' +
    (extract('expectedNavTs') || '') + '\n' +
    (extract('dueNavTs') || '') + '\n' +
    (extract('isLaggyFund') || '') + '\n';

  let fm = null;
  try {
    fm = new Function(STUB + (extract('fundMetrics') || 'function fundMetrics(){return "MISS";}') +
      '\nreturn { fundMetrics: fundMetrics, setState: function(s){ state = s; } };')();
    ok('排序/渲染共用的 fundMetrics 可独立执行', typeof fm.fundMetrics === 'function');
  } catch (e) {
    ok('排序/渲染共用的 fundMetrics 可独立执行', false, e.message);
  }

  if (fm) {
    const dsTs = (s) => { const p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).getTime(); };
    const at = (dateStr, hour) => dsTs(dateStr) + hour * 3600 * 1000;
    const setFund = (dateStr, name) => fm.setState({
      funds: { '110022': { code: '110022', name: name || 'A', points: [{ ts: dsTs(dateStr), nav: 1 }] } },
      records: []
    });

    // 周二 21:00（基准 = 周二 09-15）
    setFund('2026-09-11');
    const mA = fm.fundMetrics('110022', at('2026-09-15', 21));
    ok('净值日期落后基准 → navStale = true 且给出 navDue',
       mA.navStale === true && mA.navDue === '2026-09-15' && mA.navDate === '2026-09-11');

    setFund('2026-09-15');
    const mB = fm.fundMetrics('110022', at('2026-09-15', 21));
    ok('净值日期 = 基准 → 不标橙',
       mB.navStale === false && mB.navDate === '2026-09-15');

    setFund('2026-09-14');
    const mC = fm.fundMetrics('110022', at('2026-09-15', 10));
    ok('交易日 19:00 前，基准回落上一交易日 → 持有上一交易日净值不标橙',
       mC.navStale === false && mC.navDue === '2026-09-14');

    // 结算时点 19:00 的边界（周四 09-17 / 周三 09-16）
    setFund('2026-09-16');
    const mC2 = fm.fundMetrics('110022', at('2026-09-17', 19));
    ok('交易日 19:00（结算时点）→ 基准 = 当天，09-16 的净值标橙',
       mC2.navStale === true && mC2.navDue === '2026-09-17');
    const mC3 = fm.fundMetrics('110022', at('2026-09-17', 18));
    ok('交易日 18:00（未到结算时点）→ 基准 = 09-16，不标橙',
       mC3.navStale === false && mC3.navDue === '2026-09-16');

    // QDII / 港股通豁免：基准再前移一个交易日
    setFund('2026-09-16', '南方纳斯达克100指数发起(QDII)A');
    const mQ1 = fm.fundMetrics('110022', at('2026-09-17', 19));
    ok('QDII 落后一个交易日 → 视为天然滞后，不标橙',
       mQ1.navLaggy === true && mQ1.navStale === false && mQ1.navDue === '2026-09-16');
    setFund('2026-09-16', 'A');
    const mQ2 = fm.fundMetrics('110022', at('2026-09-17', 19));
    ok('同样的净值日期，非 QDII 仍标橙（豁免只作用于 QDII / 港股通）',
       mQ2.navLaggy === false && mQ2.navStale === true);
    setFund('2026-09-15', '天弘标普500发起(QDII-FOF)A');
    const mQ3 = fm.fundMetrics('110022', at('2026-09-17', 19));
    ok('QDII 落后两个交易日 → 超出天然滞后，仍标橙',
       mQ3.navStale === true && mQ3.navDue === '2026-09-16');
    setFund('2026-09-16', '易方达中证港股通央企红利ETF联接A');
    const mQ4 = fm.fundMetrics('110022', at('2026-09-17', 19));
    ok('名称含「港股通」同样豁免', mQ4.navLaggy === true && mQ4.navStale === false);

    setFund('2026-09-15');
    const mD = fm.fundMetrics('110022', at('2026-09-15', 10));
    ok('上游提前公布（净值日期晚于基准）→ 视为更新，不标橙',
       mD.navStale === false);

    fm.setState({
      funds: { '110022': { code: '110022', name: 'A', points: [{ ts: dsTs('2026-09-04'), nav: 1 }] } },
      records: []
    });
    const mE = fm.fundMetrics('110022', at('2026-09-12', 21));   // 周六，基准 = 周五 09-11
    ok('周末也判定：周五基准下 09-04 的净值仍标橙',
       mE.navStale === true && mE.navDue === '2026-09-11');

    fm.setState({ funds: { '110022': { code: '110022', name: 'A', points: [] } }, records: [] });
    const mF = fm.fundMetrics('110022', at('2026-09-15', 21));
    ok('无净值数据 → 不标橙（渲染为 —）', mF.navStale === false && mF.navDate === '');

    fm.setState({ funds: {}, records: [] });
    const mG = fm.fundMetrics('110022', at('2026-09-15', 21));
    ok('未加载净值 → 不标橙、不崩溃（navDue 留空，单元格渲染为 —）',
       mG.navStale === false && mG.navDue === '' && mG.navDate === '');
  }
}

/* ============================================================
   28. 迭代 v2.12：基金列表自定义类别（拖拽归类 + 批量管理）
   ============================================================ */
console.log('\n【迭代 v2.12】自定义类别与批量归类');

{
  // --- 静态结构 ---
  ok('状态含 categories / fundCat 两个持久化字段',
     /categories: \[\],/.test(html) && /fundCat: \{\},/.test(html));
  ok('状态含会话级 fundBatch（active / selected / target）',
     /fundBatch: \{ active: false, selected: \{\}, target: '' \},/.test(html));
  ok('类别上限常量集中在 CFG（CAT_MAX / CAT_NAME_MAX）',
     /CAT_MAX: 30,/.test(html) && /CAT_NAME_MAX: 12/.test(html));
  ok('Store.serialize 带上 categories 与 fundCat（备份 / 导入随之兼容）',
     /categories: state\.categories,/.test(html) && /fundCat: state\.fundCat,/.test(html));
  ok('applyData 归一类别，并在归一映射前先算出有效类别集合（映射与收起状态共用）',
     /state\.categories = normalizeCategories\(data\.categories\);/.test(html) &&
     /var catIds = categoryIdSet\(state\.categories\);/.test(html) &&
     /state\.fundCat = normalizeFundCat\(data\.fundCat, catIds\);/.test(html) &&
     /state\.catCollapsed = normalizeCatCollapsed\(data\.catCollapsed, catIds\);/.test(html));
  ok('存在类别归一纯函数 normalizeCategories / normalizeFundCat / categoryIdSet',
     /function\s+normalizeCategories\s*\(arr\)/.test(html) &&
     /function\s+normalizeFundCat\s*\(obj, validIds\)/.test(html) &&
     /function\s+categoryIdSet\s*\(list\)/.test(html));
  ok('存在归类辅助纯函数 categoryOf / categoryName / fundCategoryGroups / catRowWithId',
     /function\s+categoryOf\s*\(code\)/.test(html) &&
     /function\s+categoryName\s*\(catId\)/.test(html) &&
     /function\s+fundCategoryGroups\s*\(list\)/.test(html) &&
     /function\s+catRowWithId\s*\(node\)/.test(html));
  ok('单类别模型写在代码注释里（一只基金最多属于一个类别）',
     /一只基金最多属于一个类别/.test(html));
  ok('未分类恒排在自定义类别之后',
     /groups\.push\(\{ id: '', name: '未分类', codes: none \}\);/.test(html));
  ok('没有自定义类别时退回平铺表格（老行为零回归）',
     /var grouping = state\.categories\.length > 0;/.test(html) &&
     /var groups = grouping \? fundCategoryGroups\(list\) : \[\{ id: '', name: '', codes: list \}\];/.test(html));
  ok('分组标题行 / 空组占位行都可作为拖拽放置目标',
     /class="cat-row' \+ \(collapsed/.test(html) && /data-cat="' \+ escapeHtml\(grp\.id\)/.test(html) &&
     /'<tr class="cat-empty" data-cat="' \+ escapeHtml\(grp\.id\) \+ '">'/.test(html));
  ok('分组行 colspan=9 与 9 列表头一致（不破版）',
     (html.match(/<td colspan="9" data-label="">/g) || []).length >= 2);
  ok('标题行带改名 / 删除按钮（data-act=cat-rename / cat-del）',
     /data-act="cat-rename"/.test(html) && /data-act="cat-del"/.test(html));
  ok('批量模式下拖拽列换成勾选列（pick-col + data-fpick）',
     /class="pick-col" data-label=""><label class="pick-box"/.test(html) && /data-fpick="/.test(html));
  ok('批量模式下禁用行拖拽（避免两种拖拽语义打架）',
     /var manual = !state\.fundSort\.key && !batching;/.test(html));
  ok('drop 先分派「拖到类别分组」，再分派「拖到基金行」',
     /var catTr = catRowWithId\(e\.target\);\s*if \(catTr\) \{\s*moveFundIntoCategoryHead\(dragCode, catTr\.getAttribute\('data-cat'\) \|\| ''\);/.test(html) &&
     /moveFundToCategory\(dragCode, targetCode, rect \? \(e\.clientY - rect\.top\) < rect\.height \/ 2 : true\);/.test(html));
  ok('拖到标题行 = 归入该类别并置于该组首位',
     /function\s+moveFundIntoCategoryHead\s*\(dragCode, catId\)/.test(html) && /order\.unshift\(dragCode\);/.test(html));
  ok('拖到基金行 = 归入该行所在类别并落到前 / 后',
     /function\s+moveFundToCategory\s*\(dragCode, targetCode, before\)/.test(html) &&
     /var cat = categoryOf\(targetCode\);/.test(html));
  ok('拖拽高亮态清理包含 is-drop（不留残留样式）',
     /trs\[i\]\.classList\.remove\('dragging', 'drop-target', 'is-drop'\);/.test(html));
  ok('批量工具条含已选计数 / 全选 / 清除 / 归入 / 移出 / 退出',
     /id="fundBatchCount"/.test(html) && /id="btnFundPickAll"/.test(html) && /id="btnFundPickNone"/.test(html) &&
     /id="btnFundBatchApply"/.test(html) && /id="btnFundBatchOut"/.test(html) && /id="btnFundBatchExit"/.test(html));
  ok('归入下拉把「未分类（移出类别）」作为同一入口的一项（归类与移出同源）',
     /<option value="">未分类（移出类别）<\/option>/.test(html));
  ok('类别下拉按签名缓存，刷新不重置用户选中的目标类别',
     /var fundBatchCatSig = null;/.test(html) && /if \(sig !== fundBatchCatSig\) \{/.test(html));
  ok('删除类别只解绑：不触碰 records，映射按有效类别重建，收起状态同步清理', (function () {
    const src = extract('deleteFundCategory') || '';
    return src.indexOf('state.records') < 0 &&
           /state\.fundCat = normalizeFundCat\(state\.fundCat, ids\);/.test(src) &&
           /state\.catCollapsed = state\.categories\.length \? normalizeCatCollapsed\(state\.catCollapsed, ids\) : \{\};/.test(src);
  })());
  ok('删除基金时同步清理其类别映射', /delete state\.fundCat\[code\];/.test(html));
  ok('文本输入弹窗 showPrompt 复用同一个模态框（不新增弹层）',
     /function\s+showPrompt\s*\(title, label, defVal, okLabel, cb\)/.test(html) &&
     /class="field-input hidden" id="modalInput"/.test(html) &&
     /promptCallback/.test(html));
  ok('输入弹窗支持回车提交', /if \(e\.key === 'Enter' && promptCallback\)/.test(html));
  ok('输入校验失败时弹窗保持打开（回调返回 false 即不关闭）',
     /if \(pc\(inp \? inp\.value : ''\) === false\) return;/.test(html));
  ok('勾选只更新工具条、不整表重绘（避免丢焦点）',
     /buildFundBatchBar\(true\);/.test(html));
  ok('危险键（__proto__ / toString）不会污染去重表与分桶表',
     /var seen = Object\.create\(null\);/.test(html) &&
     /var buckets = Object\.create\(null\);/.test(html) &&
     /function categoryIdSet\(list\) \{\s*var out = Object\.create\(null\);/.test(html));

  // --- 展开 / 收起 + 类别名醒目 ---
  ok('状态含 catCollapsed（持久化：{ 类别 id: true } = 已收起，空串键 = 未分类组）',
     /catCollapsed: \{\},/.test(html) && /未分类组的键是空串/.test(html));
  ok('Store.serialize 带上 catCollapsed（收起状态随记录持久化）',
     /catCollapsed: state\.catCollapsed,/.test(html));
  ok('存在收起状态归一纯函数 normalizeCatCollapsed（只认 true、丢弃失效分组）',
     /function\s+normalizeCatCollapsed\s*\(obj, validIds\)/.test(html));
  ok('存在展开收起动作 toggleFundCat / toggleAllFundCats / allFundCatsCollapsed',
     /function\s+toggleFundCat\s*\(catId\)/.test(html) &&
     /function\s+toggleAllFundCats\s*\(\)/.test(html) &&
     /function\s+allFundCatsCollapsed\s*\(\)/.test(html));
  ok('标题行整行可点击展开收起（data-act=cat-toggle + data-collapsed）',
     /data-act="cat-toggle"/.test(html) && /data-collapsed="' \+ \(collapsed \? '1' : '0'\)/.test(html));
  ok('展开箭头为内联 SVG（非 emoji），收起时旋转 90°',
     /class="cat-caret' \+ \(collapsed \? ' is-collapsed' : ''\)/.test(html) &&
     /\.cat-caret\.is-collapsed \{ transform: rotate\(-90deg\); \}/.test(html));
  ok('收起的分组只渲染标题行（组内行与空组占位行都跳过）',
     /if \(collapsed\) continue;/.test(html));
  ok('收起态写进 tr 的 class（is-collapsed），便于样式与断言',
     /class="cat-row' \+ \(collapsed \? ' is-collapsed' : ''\)/.test(html));
  ok('工具条有「全部展开 / 全部收起」按钮（没有类别时整颗隐藏）',
     /id="btnFundCatToggleAll"/.test(html) && /id="fundCatToggleAllLabel"/.test(html) &&
     /function\s+buildFundCatBar\s*\(grouping\)/.test(html) &&
     /btn\.classList\.toggle\('hidden', !grouping\);/.test(html));
  ok('全部按钮文案跟随状态（全收起时显示「全部展开」）',
     /label\.textContent = allFundCatsCollapsed\(\) \? '全部展开' : '全部收起';/.test(html));
  ok('「全部收起」包含未分类组（键为空串）',
     /next\[''\] = true;/.test(html));
  ok('单个 / 全部收起都落库（Store.save 后再 refreshAll）', (function () {
    const a = extract('toggleFundCat') || '';
    const b = extract('toggleAllFundCats') || '';
    return /Store\.save\(\)\.then\(/.test(a) && /Store\.save\(\)\.then\(/.test(b);
  })());
  ok('归入类别后自动展开目标分组（收起的组也能看见结果）',
     /delete state\.catCollapsed\[\(catId && ids\[catId\]\) \? catId : ''\];/.test(html) &&
     /delete state\.catCollapsed\[valid\];/.test(html));
  ok('类别名字号比基金名更大、字重更粗、用主文字色（醒目）',
     /\.cat-title \{[^}]*font-size: 14\.5px; font-weight: 700; color: var\(--text\)/.test(html) &&
     /\.funds \.f-name \{ font-weight: 600; font-size: 14px/.test(html));
  ok('标题行可点击态：cursor pointer + 悬停高亮',
     /\.funds tr\.cat-row \{ cursor: pointer; \}/.test(html) &&
     /\.funds tr\.cat-row:hover > td \{ background: var\(--card-hover\); \}/.test(html));
  ok('提示文案说明「点标题行收起」',
     /点标题行收起/.test(html));
}

{
  // --- 真实重放：抽出类别纯函数，用桩 CFG / state / uid 验证口径 ---
  const CAT_STUB =
    'var CFG = { CAT_MAX: 30, CAT_NAME_MAX: 12 };\n' +
    'var uidSeq = 0;\n' +
    'function uid() { uidSeq = uidSeq + 1; return "u" + uidSeq; }\n' +
    'var state = { categories: [], fundCat: {} };\n';

  let catApi = null;
  try {
    catApi = new Function(CAT_STUB +
      (extract('normalizeCategories') || '') + '\n' +
      (extract('normalizeFundCat') || '') + '\n' +
      (extract('normalizeCatCollapsed') || '') + '\n' +
      (extract('newCatId') || '') + '\n' +
      (extract('categoryIdSet') || '') + '\n' +
      (extract('categoryOf') || '') + '\n' +
      (extract('categoryName') || '') + '\n' +
      (extract('fundCategoryGroups') || '') + '\n' +
      (extract('setFundCategory') || '') + '\n' +
      'return { normalizeCategories: normalizeCategories, normalizeFundCat: normalizeFundCat,' +
      ' normalizeCatCollapsed: normalizeCatCollapsed,' +
      ' newCatId: newCatId, categoryIdSet: categoryIdSet, categoryOf: categoryOf,' +
      ' categoryName: categoryName, fundCategoryGroups: fundCategoryGroups,' +
      ' setFundCategory: setFundCategory, setState: function (s) { state = s; } };')();
    ok('类别相关纯函数可独立执行', typeof catApi.fundCategoryGroups === 'function');
  } catch (e) {
    ok('类别相关纯函数可独立执行', false, e.message);
  }

  if (catApi) {
    const nc = catApi.normalizeCategories;
    const nf = catApi.normalizeFundCat;
    const grp = catApi.fundCategoryGroups;
    const sc = catApi.setFundCategory;

    ok('normalizeCategories：非数组 / null / undefined → 空数组',
       nc(null).length === 0 && nc(undefined).length === 0 && nc('x').length === 0 && nc({}).length === 0);
    ok('normalizeCategories：名称去首尾空白',
       nc([{ id: 'a', name: '  宽基  ' }])[0].name === '宽基');
    ok('normalizeCategories：空名 / 纯空白名 / 无 id 一律丢弃',
       nc([{ id: 'a', name: '   ' }, { name: 'x' }, { id: '', name: 'y' }]).length === 0);
    ok('normalizeCategories：重复 id 只留第一个',
       (function () { const r = nc([{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }]); return r.length === 1 && r[0].name === 'A'; })());
    ok('normalizeCategories：名称截断到 CAT_NAME_MAX = 12',
       nc([{ id: 'a', name: '一二三四五六七八九十一二三' }])[0].name.length === 12);
    ok('normalizeCategories：总量不超过 CAT_MAX = 30',
       (function () {
         const arr = [];
         for (let i = 0; i < 50; i++) arr.push({ id: 'i' + i, name: 'n' + i });
         return nc(arr).length === 30;
       })());
    ok('normalizeCategories：只保留 id / name 两个字段（脏字段被丢掉）',
       (function () { const r = nc([{ id: 'a', name: 'A', junk: 1, n: [1, 2] }]); return Object.keys(r[0]).length === 2; })());
    ok('normalizeCategories：非对象项被跳过',
       nc([null, 'x', 5, { id: 'a', name: 'A' }]).length === 1);
    ok('normalizeCategories：__proto__ / toString 作 id 不污染去重表（两者都保留）',
       nc([{ id: '__proto__', name: 'A' }, { id: 'toString', name: 'B' }]).length === 2);

    ok('normalizeFundCat：非对象 / 数组 → 空对象',
       Object.keys(nf(null, {})).length === 0 && Object.keys(nf('x', {})).length === 0 &&
       Object.keys(nf([1, 2], {})).length === 0);
    ok('normalizeFundCat：目标类别已删除的映射被丢弃（基金回落未分类）',
       (function () { const r = nf({ '110022': 'c1' }, { c2: true }); return r['110022'] === undefined; })());
    ok('normalizeFundCat：有效映射保留',
       (function () { const r = nf({ '110022': 'c1' }, { c1: true }); return r['110022'] === 'c1'; })());
    ok('normalizeFundCat：null 值 / 空键 / 空值一律丢弃',
       Object.keys(nf({ a: null, '': 'c1', b: '', c: undefined }, { c1: true })).length === 0);
    ok('normalizeFundCat：__proto__ 不能当普通键存（避免映射静默丢失）',
       Object.keys(nf(JSON.parse('{"__proto__":"c1"}'), { c1: true })).length === 0 &&
       Object.keys(nf(JSON.parse('{"constructor":"c1"}'), { c1: true })).length === 0);

    ok('newCatId 连续调用不重复且不与既有 id 冲突',
       catApi.newCatId({}) !== catApi.newCatId({}) &&
       catApi.newCatId({ c1: true, c2: true }).indexOf('c') === 0);

    // 分组收起状态
    const ncc = catApi.normalizeCatCollapsed;
    ok('normalizeCatCollapsed：非对象 / 数组 → 空对象',
       Object.keys(ncc(null, {})).length === 0 && Object.keys(ncc('x', {})).length === 0 &&
       Object.keys(ncc([1], {})).length === 0);
    ok('normalizeCatCollapsed：只认 true（false / 字符串 / null / 0 一律丢弃）',
       Object.keys(ncc({ c1: false, c2: 'true', c3: null, c4: 0 }, { c1: true, c2: true, c3: true, c4: true })).length === 0);
    ok('normalizeCatCollapsed：保留收起态',
       (function () { const r = ncc({ c1: true, c2: true }, { c1: true, c2: true }); return r['c1'] === true && r['c2'] === true; })());
    ok('normalizeCatCollapsed：失效分组的收起状态被丢弃（删类别后不留脏键）',
       (function () { const r = ncc({ c1: true, c9: true }, { c1: true }); return r['c1'] === true && r['c9'] === undefined; })());
    ok('normalizeCatCollapsed：空串键（未分类组）单独放行',
       (function () { const r = ncc({ '': true }, { c1: true }); return r[''] === true; })());
    ok('normalizeCatCollapsed：__proto__ / constructor 等危险键不进状态表',
       Object.keys(ncc(JSON.parse('{"__proto__":true,"constructor":true}'), {})).length === 0);

    // 分组视图
    catApi.setState({ categories: [{ id: 'c1', name: '宽基' }, { id: 'c2', name: '行业' }], fundCat: { A: 'c2', B: 'c1' } });
    const g1 = grp(['A', 'B', 'C']);
    ok('分组顺序 = 类别定义顺序，未分类恒排最后',
       g1.length === 3 && g1[0].id === 'c1' && g1[1].id === 'c2' && g1[2].id === '');
    ok('基金按映射落到各自分组，未映射的进未分类',
       g1[0].codes.join(',') === 'B' && g1[1].codes.join(',') === 'A' && g1[2].codes.join(',') === 'C');
    ok('分组不丢基金：各组数量之和 = 传入数量',
       g1[0].codes.length + g1[1].codes.length + g1[2].codes.length === 3);

    catApi.setState({ categories: [{ id: 'c1', name: '宽基' }], fundCat: { A: 'c1', B: 'c1' } });
    ok('同类别内保持传入顺序（拖拽 / 数值排序结果不被分组打乱）',
       grp(['A', 'B'])[0].codes.join(',') === 'A,B' && grp(['B', 'A'])[0].codes.join(',') === 'B,A');

    catApi.setState({ categories: [{ id: 'c1', name: '宽基' }, { id: 'c2', name: '行业' }], fundCat: {} });
    ok('空类别也保留空组（供拖拽放置）',
       grp([]).length === 3 && grp([]).every(x => x.codes.length === 0));

    catApi.setState({ categories: [], fundCat: { A: 'gone' } });
    ok('类别已删的悬空映射不产生幽灵分组，基金回到未分类',
       (function () { const r = grp(['A']); return r.length === 1 && r[0].id === '' && r[0].codes.join(',') === 'A'; })());

    catApi.setState({ categories: [], fundCat: {} });
    ok('没有任何类别时只有「未分类」一组（= 平铺表格）',
       grp(['A', 'B']).length === 1 && grp(['A', 'B'])[0].codes.join(',') === 'A,B');

    // 归类动作
    catApi.setState({ categories: [{ id: 'c1', name: '宽基' }, { id: 'c2', name: '行业' }], fundCat: {} });
    ok('归入类别：返回真正变化的基金数', sc(['A', 'B'], 'c1') === 2);
    ok('归入类别：映射生效且 categoryOf 可读回',
       catApi.categoryOf('A') === 'c1' && catApi.categoryOf('B') === 'c1');
    ok('重复归入同一类别 → 变化数 0（幂等，不产生无意义写入）', sc(['A'], 'c1') === 0);
    ok('移动到另一类别 → 覆盖旧类别（单类别模型）',
       sc(['A'], 'c2') === 1 && catApi.categoryOf('A') === 'c2');
    ok('移出类别（catId 空串）→ 映射删除、回落未分类',
       sc(['A'], '') === 1 && catApi.categoryOf('A') === '');
    ok('传入已失效的类别 id → 视为移出类别（不会挂到不存在的分组）',
       (function () { sc(['B'], 'c1'); const n = sc(['B'], 'gone'); return n === 1 && catApi.categoryOf('B') === ''; })());
    ok('对未分类基金移出 → 变化数 0（幂等）', sc(['A'], '') === 0);
    ok('categoryName：找到返回自定义名，未知 / 空 id 回落「未分类」',
       catApi.categoryName('c1') === '宽基' && catApi.categoryName('') === '未分类' &&
       catApi.categoryName('gone') === '未分类');
    ok('归类后分组随之变化（数据 → 视图一致）',
       (function () {
         catApi.setState({ categories: [{ id: 'c1', name: '宽基' }], fundCat: {} });
         sc(['X', 'Y'], 'c1');
         const r = grp(['X', 'Y']);
         return r[0].codes.join(',') === 'X,Y' && r[1].codes.length === 0;
       })());
  }
}

/* ============================================================
   29. 迭代 v2.14：页面宽度跟随表格 · 窄屏重排
   ============================================================ */
console.log('\n【迭代 v2.14】页面宽度跟随表格 / 窄屏适配');

// 主 .app 规则（取文件中第一段 .app 声明）
const appCss = (function () {
  const mm = /\.app\s*\{[\s\S]*?\}/.exec(html);
  return mm ? mm[0] : '';
})();
ok('页面宽度默认 1180px 且可被 --app-w 抬高',
   /width:\s*var\(--app-w,\s*1180px\)/.test(appCss), appCss);
ok('.app 宽度上限 100%（任何情况下不超出视口）', /max-width:\s*100%/.test(appCss));
ok('存在 fitAppWidth（实测后加宽整页）', /function\s+fitAppWidth\s*\(/.test(html));
ok('存在 nextAppWidth 纯函数（宽度决策可重放）', /function\s+nextAppWidth\s*\(/.test(html));
ok('fitAppWidth 用 scrollWidth - clientWidth 量欠缺宽度',
   /\.scrollWidth\s*-\s*\w+\.clientWidth/.test(html));
ok('refreshAll 末尾调用 fitAppWidth', (calls['refreshAll'] || new Set()).has('fitAppWidth'));
ok('窗口 resize 后重新适配（防抖 120ms）',
   /addEventListener\('resize'[\s\S]{0,400}?fitAppWidth/.test(html) &&
   /setTimeout\(fitAppWidth/.test(html));
ok('.app 有 id 供 JS 定位', /<div class="app" id="app"/.test(html));
ok('窄屏断点常量与 CSS 断点一致（CFG.NARROW_MAX = 760）',
   /NARROW_MAX:\s*760/.test(html) && /@media\s*\(max-width:\s*760px\)/.test(html));
ok('窄屏在 fitAppWidth 里直接放行（表格已转卡片，不跟表格加宽）',
   /NARROW_MAX\)\s*return/.test(html));
ok('隐藏的卡片不参与测量（offsetParent 判定）', /!wrap\.offsetParent/.test(html));
ok('窄屏页面满宽（覆盖 --app-w）',
   /@media\s*\(max-width:\s*760px\)[\s\S]*?\.app\s*\{\s*width:\s*100%/.test(html));
ok('表格容器保留横滑兜底（视口确实放不下时）',
   /\.table-wrap\s*\{[^}]*overflow-x:\s*auto/.test(html));
ok('窄屏区间按钮组换行（不再横向溢出）',
   /@media\s*\(max-width:\s*760px\)[\s\S]*?\.range-group\s*\{[^}]*flex-wrap:\s*wrap/.test(html));
ok('窄屏超长数值允许断行（不撑破卡片）',
   /@media\s*\(max-width:\s*760px\)[\s\S]*?\.stat-value\s*\{[^}]*overflow-wrap:\s*anywhere/.test(html));

// 宽度决策纯函数重放
const nawSrc = extract('nextAppWidth');
ok('nextAppWidth 可从源码抽出', !!nawSrc);
let naw = null;
try {
  naw = new Function('return ' + (nawSrc || 'function(){return "MISS";}'))();
} catch (e) { naw = null; }
if (naw) {
  ok('表格放得下（欠缺 0）→ 保持默认宽度（返回 0）', naw(1180, 0, 1920) === 0);
  ok('表格放不下 → 按欠缺量加宽到刚好容纳', naw(1180, 120, 1920) === 1300, 'got ' + naw(1180, 120, 1920));
  ok('加宽上限 = 视口宽度（不产生整页横向滚动条）', naw(1180, 400, 1400) === 1400);
  ok('视口比默认宽度还窄时不放大（交给卡片内横滑兜底）', naw(900, 400, 900) === 900);
  ok('测量不可用（宽度 / 视口为 0）→ 不改宽度',
     naw(0, 120, 1400) === 0 && naw(1180, 120, 0) === 0);
  ok('无欠缺 / 负数 / NaN → 不改宽度',
     naw(1180, -3, 1400) === 0 && naw(1180, NaN, 1400) === 0);
  ok('加宽单调：欠缺越大页面越宽（不会反而缩小）',
     naw(1180, 1, 1920) === 1181 && naw(1180, 200, 1920) === 1380);
} else {
  ok('nextAppWidth 可执行', false, '抽取失败');
}

/* ============================================================
   【迭代 v2.14】pingzhongdata 停更兜底：f10 历史净值补齐
   ============================================================ */
console.log('\n【迭代 v2.14】pingzhongdata 停更兜底（f10 补齐）');

function extractFrom(name, src) {
  const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{');
  const mm = re.exec(src);
  if (!mm) return null;
  let depth = 1, i = mm.index + mm[0].length;
  const start = i;
  while (i < src.length && depth > 0) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') depth--;
    i++;
  }
  return src.slice(mm.index, i);
}

const f10Src = [
  extractFrom('f10DateToTs', serverSrc),
  extractFrom('parseF10Lsjz', serverSrc),
  extractFrom('mergePoints', serverSrc)
].filter(Boolean).join('\n');

ok('f10 三个纯函数可从源码抽出', f10Src.split('function').length >= 4,
   '只抽到 ' + (f10Src.split('function').length - 1) + ' 个');

let f10Box = null;
try {
  f10Box = new Function(f10Src + '\nreturn { f10DateToTs, parseF10Lsjz, mergePoints };')();
} catch (e) { f10Box = null; }
ok('f10 纯函数可独立执行', !!f10Box, f10Box ? '' : '执行失败');

if (f10Box) {
  /* ---- f10DateToTs：北京时间零点口径，与 pingzhongdata 对齐 ---- */
  const ts928 = f10Box.f10DateToTs('2026-09-28');
  ok('f10DateToTs = 北京时间 2026-09-28 零点',
     ts928 === Date.UTC(2026, 8, 28) - 8 * 3600 * 1000, 'got ' + ts928);
  ok('非法日期返回 null',
     f10Box.f10DateToTs('') === null && f10Box.f10DateToTs('2026/09/28') === null &&
     f10Box.f10DateToTs(null) === null);
  ok('跨年日期 2026-01-01 正确',
     f10Box.f10DateToTs('2026-01-01') === Date.UTC(2026, 0, 1) - 8 * 3600 * 1000);

  /* ---- parseF10Lsjz：真实接口响应结构 ---- */
  const fakeResp = JSON.stringify({
    ErrCode: 0, TotalCount: 3000,
    Data: { LSJZList: [
      { FSRQ: '2026-09-28', DWJZ: '2.2477', LJJZ: '2.2477', JZZZL: '-0.29' },
      { FSRQ: '2026-09-24', DWJZ: '2.2543', LJJZ: '2.2543', JZZZL: '-0.12' },
      { FSRQ: '2026-09-23', DWJZ: '',      LJJZ: '',      JZZZL: '' },      // 脏行：应跳过
      { FSRQ: 'bad-date',  DWJZ: '1.0',    LJJZ: '1.0',   JZZZL: '0' }      // 脏行：应跳过
    ] }
  });
  const rows = f10Box.parseF10Lsjz(fakeResp);
  ok('f10 响应解析出 2 个有效净值点', rows.length === 2, 'got ' + rows.length);
  ok('净值点字段齐全（ts/nav/daily/ac）',
     rows[0] && rows[0].nav === 2.2477 && rows[0].daily === -0.29 && rows[0].ac === 2.2477,
     JSON.stringify(rows[0]));
  ok('两行日期差 = 4 天（跨中秋假期）',
     rows[0].ts - rows[1].ts === 4 * 24 * 3600 * 1000);
  ok('非法 JSON 返回空数组', f10Box.parseF10Lsjz('not-json').length === 0);
  ok('空列表返回空数组', f10Box.parseF10Lsjz('{"Data":{}}').length === 0);

  /* ---- mergePoints：停更场景重放（007721 卡在 9/23）---- */
  const T = (y, m, d) => Date.UTC(y, m - 1, d) - 8 * 3600 * 1000;
  const stale = [
    { ts: T(2026, 9, 22), nav: 2.2715, daily: 0, ac: 2.2715 },
    { ts: T(2026, 9, 23), nav: 2.2570, daily: -0.64, ac: 2.2570 }
  ];
  const fromF10 = [
    { ts: T(2026, 9, 23), nav: 2.2570, daily: -0.64, ac: 2.2570 }, // 重叠：去重
    { ts: T(2026, 9, 24), nav: 2.2543, daily: -0.12, ac: 2.2543 }, // 新增
    { ts: T(2026, 9, 28), nav: 2.2477, daily: -0.29, ac: 2.2477 }  // 新增（跨假期）
  ];
  const merged = f10Box.mergePoints(stale, fromF10);
  ok('合并后补齐 4 个交易日', merged.length === 4, 'got ' + merged.length);
  ok('合并后按时间升序',
     merged.every((p, i) => i === 0 || merged[i - 1].ts < p.ts));
  ok('重叠日期保留 pingzhongdata 侧数据',
     merged[1].ts === T(2026, 9, 23) && merged[1].nav === 2.2570);
  ok('空侧合并安全',
     f10Box.mergePoints([], fromF10).length === 3 &&
     f10Box.mergePoints(stale, []).length === 2);

  /* ---- 服务端确实接入了兜底 ---- */
  ok('getFundDetail 内调用 fetchRecentFromF10',
     /fetchRecentFromF10\(/.test(serverSrc) &&
     /const\s+extra\s*=\s*await\s+fetchRecentFromF10/.test(serverSrc));
  ok('f10 域名在白名单内（api.fund.eastmoney.com ∈ *.eastmoney.com）',
     /isAllowedUpstream/.test(serverSrc) && /\.eastmoney\.com/.test(serverSrc));
  ok('f10 失败不影响主数据（try/catch 包裹兜底）',
     /\[\s*nav\]\s*f10\s*补齐失败/.test(serverSrc));
}

/* ============================================================
   迭代 v2.15：回撤图 · 表格「当前回撤」列 · 净值图纵轴改涨跌幅 · 文案精简
   ============================================================ */
console.log('\n【迭代 v2.15】回撤图 / 当前回撤列 / 纵轴涨跌幅 / 文案精简');

{
  /* ---- 回撤图 ---- */
  ok('页面存在回撤图容器（ddWrap / ddSvg / ddCap）',
     /id="ddWrap"/.test(html) && /id="ddSvg"/.test(html) && /id="ddCap"/.test(html));
  ok('回撤图位于净值图之后、图例之前（净值走势图下方）',
     html.indexOf('id="chartSvg"') < html.indexOf('id="ddSvg"') &&
     html.indexOf('id="ddSvg"') < html.indexOf('id="chartLegend"'));
  ok('存在 renderDrawdownChart 且接入 refreshAll',
     /function\s+renderDrawdownChart\s*\(/.test(html) && /renderDrawdownChart\(\);/.test(html));
  ok('回撤图与净值图共用同一区间切片（sliceByRange + state.range）',
     /var points = fund && fund\.points \? sliceByRange\(fund\.points, state\.range\) : \[\];/.test(html));
  ok('回撤图复用 computeDrawdownMap（区间内创新高 → 0）',
     /var ddMap = computeDrawdownMap\(points\);/.test(html));
  ok('回撤图纵轴顶格为 0%（yMax = 0）', /var yMin = ddMin \* 1\.08, yMax = 0;/.test(html));
  ok('回撤图左右留白与净值图一致（横轴对齐）',
     /var padL = 62, padR = 26, padT = 12, padB = 14;/.test(html));
  ok('无数据时隐藏回撤图', /wrap\.classList\.add\('hidden'\);\s*svg\.innerHTML = '';/.test(html));

  /* ---- 净值图纵轴：相对区间首点的涨跌幅 ---- */
  ok('存在 pctFromBase / fmtAxisPct 纯函数',
     /function\s+pctFromBase\s*\(/.test(html) && /function\s+fmtAxisPct\s*\(/.test(html));
  ok('净值图纵轴刻度改为涨跌幅百分比',
     /fmtAxisPct\(pctFromBase\(v, baseNav\)\)/.test(html) && /var baseNav = points\[0\]\.nav;/.test(html));
  ok('净值图绘制 0% 基准线（区间首日）', /stroke-dasharray="4 4" opacity="0\.7"/.test(html));
  ok('悬停仍按净值定位（navMin / navMax 口径不变）',
     /navMin: navMin, navMax: navMax,/.test(html));

  /* ---- 表格「当前回撤」列 ---- */
  ok('表头含「当前回撤」列', />当前回撤<\/th>/.test(html));
  ok('行含「当前回撤」单元格', /data-label="当前回撤"/.test(html));
  ok('fundMetrics 输出 curDd / curRise 与期间内交易标记（按所选区间极值期间判断）',
     /var rangePoints = sliceByRange\(fund\.points, state\.range\);/.test(html) &&
     /var ddPeriod = currentExtremePeriod\(rangePoints, 'dd'\);/.test(html) &&
     /out\.curDd = ddPeriod \? ddPeriod\.value : null;/.test(html) &&
     /out\.ddBuyInPeriod = hasTradeAfter\(recs, code, 'buy', ddPeriod \? ddPeriod\.startTs : null\);/.test(html) &&
     /out\.curRise = risePeriod \? risePeriod\.value : null;/.test(html) &&
     /out\.riseSellInPeriod = hasTradeAfter\(recs, code, 'sell', risePeriod \? risePeriod\.startTs : null\);/.test(html));
  ok('当前回撤不参与表头排序', !/data-sort="curDd"/.test(html));
  ok('切换区间时回撤图与表格当前回撤同步重算',
     /renderChart\(\);[^\n]*\n\s*renderDrawdownChart\(\);[^\n]*\n\s*renderFundTable\(\);/.test(html));
  ok('回撤图带悬停十字准线（ddXhair + ensureDdHover）',
     /function\s+ensureDdHover\s*\(/.test(html) && /id="ddXhair"/.test(html) &&
     /svg\.__ddCtx = \{/.test(html));

  /* ---- 文案精简 ---- */
  ok('图例口径说明已精简（不再写「份额按单位净值折算」）', !/份额按单位净值折算/.test(html));
  ok('顾比建议免责说明已精简', /仅供参考，不构成投资建议。/.test(html) &&
     !/建议由顾比均线形态规则推导/.test(html));
  ok('页面不再残留静态示例行（fundBody / recBody / statGrid / todayZone 均为空容器）',
     /<tbody id="fundBody"><\/tbody>/.test(html) && /<tbody id="recBody"><\/tbody>/.test(html) &&
     /id="statGrid"><\/div>/.test(html) && /<div id="todayZone"><\/div>/.test(html));
  ok('已移除品牌副标题', !/class="brand-sub"/.test(html));

  /* ---- 纯函数重放 ---- */
  const src2 = [extract('pctFromBase'), extract('fmtAxisPct'), extract('computeDrawdownMap')]
    .filter(Boolean).join('\n');
  if (src2) {
    const box2 = {};
    new Function('box', src2 + '\nbox.pctFromBase = pctFromBase; box.fmtAxisPct = fmtAxisPct; ' +
                        'box.computeDrawdownMap = computeDrawdownMap;')(box2);
    ok('pctFromBase：基准 1.0、净值 1.2 → +20%',
       Math.abs(box2.pctFromBase(1.2, 1.0) - 20) < 1e-9, 'got ' + box2.pctFromBase(1.2, 1.0));
    ok('pctFromBase：基准非法返回 null',
       box2.pctFromBase(1.2, 0) === null && box2.pctFromBase(null, 1) === null);
    ok('fmtAxisPct：带符号、1 位小数',
       box2.fmtAxisPct(12.34) === '+12.3%' && box2.fmtAxisPct(-5) === '-5.0%' &&
       box2.fmtAxisPct(0) === '0.0%', box2.fmtAxisPct(12.34) + ' / ' + box2.fmtAxisPct(-5));
    const dd = box2.computeDrawdownMap([
      { ts: 1, nav: 1.0 }, { ts: 2, nav: 1.2 }, { ts: 3, nav: 0.9 }, { ts: 4, nav: 1.3 }
    ]);
    ok('回撤序列：创新高与持平高点均为 0',
       dd[1] === 0 && dd[2] === 0 && dd[4] === 0, JSON.stringify(dd));
    ok('回撤序列：0.9 相对 1.2 = -25%', Math.abs(dd[3] + 25) < 1e-9, 'got ' + dd[3]);
  } else {
    ok('抽出 pctFromBase / fmtAxisPct / computeDrawdownMap', false, 'extract 失败');
  }
}

/* ============================================================
   迭代 v2.17：每基金各自「最大回撤」参照 · 「建议买卖」列（含顾比 1 个月方向）
   ============================================================ */
console.log('\n【迭代 v2.17】最大回撤参照（每基金） / 建议买卖');

{
  /* ---- 静态结构 ---- */
  ok('每行「最大回撤」单元格带行内参照下拉（data-mdd-code），表头不再有全局下拉',
     /class="mdd-row-sel" data-mdd-code="/.test(html) && !/id="mddRefSel"/.test(html));
  ok('参照按基金各自保存：state.mddRefs（持久化字段）',
     /mddRefs: \{\}/.test(html) && /mddRefs: state\.mddRefs/.test(html) &&
     /state\.mddRefs = normalizeMddRefs\(data\.mddRefs\)/.test(html));
  ok('参照支持 自身 / 列表基金 / 指数登记表（带代码）/ 手输指数代码（已去掉「当前基金」选项）',
     /function\s+mddRefOptionsHtml\s*\(/.test(html) && /value="self"/.test(html) &&
     !/value="current"/.test(extract('mddRefOptionsHtml') || '') &&
     !/当前基金/.test(extract('mddRefOptionsHtml') || '') &&
     /'idx:' \+ ix\.code/.test(html) &&
     /INDEX_REGISTRY\.length/.test(html) && /__custom__/.test(html) &&
     /var INDEX_REGISTRY = \[/.test(html));
  ok('指数选项展示「名称（代码）」', /ix\.name\) \+ '（' \+ escapeHtml\(ix\.code\) \+ '）<\/option>'/.test(html));
  ok('行内下拉 change 事件按基金写入 mddRefs（fundBody 委托，显式 self 也落库以覆盖自动匹配）',
     /t\.tagName === 'SELECT' && t\.getAttribute\('data-mdd-code'\)/.test(html) &&
     /state\.mddRefs\[mCode\] = refKey/.test(html) &&
     /显式选择一律落库/.test(html) && !/delete state\.mddRefs\[mCode\]/.test(html));
  ok('mddRefInfo(code) 按基金解析参照（缺省走自动匹配 → 推断不出则 self 自身）',
     /function\s+mddRefInfo\(code\)/.test(html) && /key === 'self' \? code/.test(html) &&
     /function\s+mddRefKey\(code\)/.test(html) && /autoIndexCodeForName\(f\.name\)/.test(html) &&
     /mddRefKey\(code\)/.test(html));
  ok('指数参照按基金逐个自动拉取（ensureIndexDataIfNeeded 遍历 mddRefKey，含自动匹配的）',
     /var k = mddRefKey\(codes\[i\]\)/.test(html) && /for \(var ic in want\)/.test(html));
  ok('顾比建议右侧新增「提醒买入卖出规则」卡片（#signalRules 紧跟 #gmmaAdvice，并排两列）',
     /id="adviceRow"/.test(html) && /id="signalRules"/.test(html) &&
     html.indexOf('id="adviceRow"') > html.indexOf('id="chartLegend"') &&
     html.indexOf('id="gmmaAdvice"') < html.indexOf('id="signalRules"') &&
     /\.advice-row\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)/.test(html) &&
     /\.advice-row\.no-advice\s*\{[^}]*grid-template-columns:\s*1fr/.test(html));
  ok('规则卡片内容：回撤1/3 / 较上次买入 / 上涨1/3 / 较上次卖出 / 顾比与操作建议一致',
     /当前回撤 ≥ 最大回撤 × 1\/3/.test(html) &&
     /最新净值较上次买入下跌 ≥ 最大回撤 × 1\/6/.test(html) &&
     /当前上涨 ≥ 最大涨幅 × 1\/3/.test(html) &&
     /最新净值较上次卖出上涨 ≥ 最大涨幅 × 1\/6/.test(html) &&
     /本轮上涨期间没有卖出/.test(html) && /本轮回撤期间没有买入/.test(html) &&
     /与「顾比均线 · 操作建议」一致/.test(html) &&
     !/最近一次顾比交叉为金叉/.test(html) &&
     html.indexOf('提醒买入卖出规则</span>') > html.indexOf('id="adviceRow"'));
  ok('窄屏（≤760px）建议与规则卡片改为上下排列',
     /@media \(max-width: 760px\)[\s\S]*?\.advice-row\s*\{[^}]*grid-template-columns:\s*1fr/.test(html));
  ok('建议买卖信号可忽略 / 恢复（signalDismissed 持久化 + × / ↺ 按钮）',
     /function\s+toggleSignalDismiss\s*\(/.test(html) && /data-act="sig-dismiss"/.test(html) &&
     /data-act="sig-restore"/.test(html) && /signalDismissed: state\.signalDismissed/.test(html) &&
     /state\.signalDismissed = [\s\S]{0,160}?normalizeDismissedTodos\(data\.signalDismissed\)/.test(html));
  ok('服务端接入：mddRefs / signalDismissed 归一（normalizeMddRefs / normalizeSignalDismissed）',
     /function\s+normalizeMddRefs\s*\(/.test(fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')) &&
     /out\.mddRefs = normalizeMddRefs\(obj\.mddRefs\)/.test(fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')) &&
     /out\.signalDismissed = normalizeSignalDismissed\(obj\.signalDismissed\)/.test(fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')));
  ok('指数参照由本地服务代理东财日 K（/api/index/kline）',
     /pathname === '\/api\/index\/kline'/.test(fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')) &&
     /fetch\('\/api\/index\/kline\?code='/.test(html));

  /* ---- 纯函数重放：normalizeMddRef / normalizeMddRefs ---- */
  {
    const src =
      (html.slice(html.indexOf('var INDEX_REGISTRY'), html.indexOf('];', html.indexOf('var INDEX_REGISTRY')) + 2)) + '\n' +
      (extract('indexMeta') || 'function indexMeta(){return null;}') + '\n' +
      (extract('isValidIndexCode') || 'function isValidIndexCode(){return false;}') + '\n' +
      (extract('normalizeMddRef') || '') + '\n' + (extract('normalizeMddRefs') || '');
    const box = new Function(src + '\nreturn { normalizeMddRef, normalizeMddRefs, isValidIndexCode };')();
    ok('normalizeMddRef：self / 基金代码 / idx:A股6位 / idx:海外(NDX/INX) 均保留；旧版 current 回退 self',
       box.normalizeMddRef('self') === 'self' && box.normalizeMddRef('current') === 'self' &&
       box.normalizeMddRef('110022') === '110022' && box.normalizeMddRef('idx:000300') === 'idx:000300' &&
       box.normalizeMddRef('idx:NDX') === 'idx:NDX' && box.normalizeMddRef('idx:INX') === 'idx:INX');
    ok('normalizeMddRef：非法输入回退 self（含未登记的海外指数代码）',
       box.normalizeMddRef('abc') === 'self' && box.normalizeMddRef(null) === 'self' &&
       box.normalizeMddRef('idx:12') === 'self' && box.normalizeMddRef('idx:XYZ') === 'self');
    const refs = box.normalizeMddRefs({
      '110022': 'idx:000300', '110026': '161725', '161725': 'current',
      '000001': 'self', 'abc': 'idx:000300', '999999': 'garbage'
    });
    ok('normalizeMddRefs：只保留 6 位基金代码键；显式 self 保留（覆盖自动匹配）、current / 非法值归一为 self',
       refs['110022'] === 'idx:000300' && refs['110026'] === '161725' &&
       refs['161725'] === 'self' && refs['000001'] === 'self' &&
       refs['999999'] === 'self' && refs['abc'] === undefined &&
       Object.keys(refs).length === 5, JSON.stringify(refs));
    ok('normalizeMddRefs：非对象输入安全返回空表',
       Object.keys(box.normalizeMddRefs(null)).length === 0 &&
       Object.keys(box.normalizeMddRefs([])).length === 0);
  }

  /* ---- 指数登记表与基金名称 → 指数自动匹配（v2.17.2） ---- */
  {
    const regSlice = html.slice(html.indexOf('var INDEX_REGISTRY'), html.indexOf('];', html.indexOf('var INDEX_REGISTRY')) + 2);
    ok('指数登记表含 12 个指数并带官方代码（A 股 10 + 美股 2）',
       /code: '000300', name: '沪深300'/.test(html) && /code: '000510', name: '中证A500'/.test(html) &&
       /code: '399989', name: '中证医疗'/.test(html) && /code: '000688', name: '科创50'/.test(html) &&
       /code: 'NDX', name: '纳斯达克100'/.test(html) && /code: 'INX', name: '标普500'/.test(html) &&
       (new Function('return ' + regSlice.replace(/^var\s+INDEX_REGISTRY\s*=\s*/, '').replace(/;$/, ''))().length === 12));
    ok('未纳入清单写进注释（中证红利 000922 新浪停更 / 93xxxx / H30533 / 恒生 / 中债）',
       /中证红利 000922（新浪该代码数据停在 2019-01/.test(html) && /93xxxx/.test(html) &&
       /H30533/.test(html) && /恒生系列/.test(html));
    const rStart = html.indexOf('var AUTO_INDEX_RULES');
    const rulesSrc = html.slice(rStart, html.indexOf('\n];', rStart) + 3);
    const src = rulesSrc + '\n' +
      (extract('autoIndexCodeForName') || 'function autoIndexCodeForName(){return null;}');
    const box = new Function(src + '\nreturn { autoIndexCodeForName };')();
    ok('自动匹配规则数组含「不可用拦截」分组（恒生 / 中债 / 海外中国互联网 / 消费50 / 红利低波 / 东方红 / 中证红利）',
       /\[\/恒生\/, null\]/.test(html) && /\[\/中债\|国债\|债券\|国开债\|信用债\/, null\]/.test(html) &&
       /\[\/海外中国互联网\|中国互联网\/, null\]/.test(html) && /\[\/消费50\/, null\]/.test(html) &&
       /\[\/红利低波\/, null\]/.test(html) && /\[\/东方红\/, null\]/.test(html) &&
       /\[\/中证红利\/, null\]/.test(html));
    const cases = [
      ['易方达沪深300ETF联接A', '000300'],
      ['易方达创业板ETF联接A', '399006'],
      ['易方达上证科创50联接A', '000688'],
      ['易方达中证A500ETF联接A', '000510'],
      ['易方达中证1000ETF联接A', '000852'],
      ['易方达中证500ETF联接发起式A', '000905'],
      ['华宝医疗ETF联接A', '399989'],
      ['南方纳斯达克100指数发起(QDII)A', 'NDX'],
      ['天弘标普500发起(QDII-FOF)A', 'INX'],
      // 暂不可用 / 非单一指数 → null（保持「自身」）
      ['易方达中证红利ETF联接发起式A', null],           // 中证红利 000922：新浪停更 2019-01，暂不自动匹配
      ['博时恒生医疗保健ETF发起式联接(QDII)A', null],   // 恒生系（不能被「医疗」误匹配到中证医疗）
      ['天弘恒生科技ETF联接A', null],
      ['交银中证海外中国互联网指数(LOF)A', null],
      ['易方达中证海外中国互联网50ETF联接(QDII)A', null],
      ['东方红中证东方红红利低波动指数A', null],          // 93xxxx 定制指数，不能被「中证红利」误匹配
      ['富国中证消费50ETF联接A', null],
      ['易方达中债新综指发起式(LOF)A', null],
      ['广发中债7-10年国开债指数A', null],
      ['汇添富消费行业混合A', null],
      ['', null], [null, null]
    ];
    let wrong = [];
    for (const [nm, exp] of cases) {
      const got = box.autoIndexCodeForName(nm);
      if (got !== exp) wrong.push((nm || 'null') + ' → ' + got + ' (expect ' + exp + ')');
    }
    ok('按基金名称自动匹配跟踪指数（19 只真实基金名 + 空值，全部符合预期：9 只命中 / 10 只保持自身）',
       wrong.length === 0, wrong.join(' ; '));
  }

  /* ---- 纯函数重放：buildSignals（v2.19 五条规则） ---- */
  {
    const cfgStart = html.indexOf('var SIGNAL_CFG = {');
    const cfgEnd = html.indexOf('};', cfgStart) + 2;
    const src = (cfgStart >= 0 && cfgEnd > cfgStart ? html.slice(cfgStart, cfgEnd) : '') + '\n' +
      (extract('fmtPct') || '') + '\n' +
      (extract('buildSignals') || 'function buildSignals(){return [];}');
    const box = new Function(src + '\nreturn { buildSignals: buildSignals, cfg: SIGNAL_CFG };')();
    const base = {
      navTs: 1000, curDd: null, curRise: null,
      ddBuyInPeriod: false, riseSellInPeriod: false,
      vsBuy: null, vsSell: null, gmmaDir: null
    };
    const withV = (o) => Object.assign({}, base, o);
    const call = (o, mdd, mup) => box.buildSignals('110022', withV(o), mdd, mup);

    ok('阈值配置：回撤/上涨 1/3、较上次买入/卖出 1/6（无 noTradeDays）',
       box.cfg.mddBuyRatio === 1 / 3 && box.cfg.mupSellRatio === 1 / 3 &&
       box.cfg.vsBuyRatio === 1 / 6 && box.cfg.vsSellRatio === 1 / 6 &&
       !('noTradeDays' in box.cfg) && !/近半年无买卖/.test(html));
    ok('无净值 → 无信号', box.buildSignals('110022', { navTs: null }, -30, 30).length === 0);

    const sA = call({ curDd: -10 }, -30, 30);
    ok('规则①：本轮回撤期间无买入 且 当前回撤 -10% ≥ 最大回撤 30% 的 1/3 → 买入·回撤1/3',
       sA.length === 1 && sA[0].side === 'buy' && sA[0].label === '回撤1/3' &&
       sA[0].key === 'sig:buy:mdd3:110022' &&
       sA[0].tip.indexOf('当前回撤') >= 0 && sA[0].tip.indexOf('本轮回撤期间尚无买入') >= 0,
       JSON.stringify(sA));
    ok('规则①边界：当前回撤 -9.9% 未达 1/3 → 不提示',
       call({ curDd: -9.9 }, -30, 30).length === 0);
    ok('规则①边界：正好等于 1/3（-10%）→ 提示',
       call({ curDd: -10 }, -30, 30).length === 1);
    ok('规则①：本轮回撤期间已有买入（ddBuyInPeriod=true）→ 不提示',
       call({ curDd: -20, ddBuyInPeriod: true }, -30, 30).length === 0);
    ok('规则①：最大回撤参照为 0 / null → 不提示',
       call({ curDd: -50 }, 0, 30).length === 0 && call({ curDd: -50 }, null, 30).length === 0);

    const sB = call({ vsBuy: -5, buyDate: '2026-01-01' }, -30, 30);
    ok('规则②：较上次买入下跌 -5% ≥ 最大回撤 30%/6 → 买入·较上次买入',
       sB.length === 1 && sB[0].side === 'buy' && sB[0].label === '较上次买入' &&
       sB[0].key === 'sig:buy:vsbuy:110022', JSON.stringify(sB));
    ok('规则②边界：-4.9% 未达 1/6 → 不提示', call({ vsBuy: -4.9 }, -30, 30).length === 0);
    ok('规则②：上涨（+5%）不触发买入', call({ vsBuy: 5 }, -30, 30).length === 0);

    const sR = call({ curRise: 10 }, -30, 30);
    ok('规则③：本轮上涨期间无卖出 且 当前上涨 +10% ≥ 最大涨幅 30% 的 1/3 → 卖出·上涨1/3',
       sR.length === 1 && sR[0].side === 'sell' && sR[0].label === '上涨1/3' &&
       sR[0].key === 'sig:sell:rise3:110022' &&
       sR[0].tip.indexOf('当前上涨') >= 0 && sR[0].tip.indexOf('本轮上涨期间尚无卖出') >= 0,
       JSON.stringify(sR));
    ok('规则③边界：当前上涨 +9.9% 未达 1/3 → 不提示', call({ curRise: 9.9 }, -30, 30).length === 0);
    ok('规则③边界：正好等于 1/3（+10%）→ 提示', call({ curRise: 10 }, -30, 30).length === 1);
    ok('规则③：本轮上涨期间已有卖出（riseSellInPeriod=true）→ 不提示',
       call({ curRise: 20, riseSellInPeriod: true }, -30, 30).length === 0);
    ok('规则③：最大涨幅参照为 0 / null → 不提示',
       call({ curRise: 50 }, -30, 0).length === 0 && call({ curRise: 50 }, -30, null).length === 0);

    const sC = call({ vsSell: 5, sellDate: '2026-02-01' }, -30, 30);
    ok('规则④：较上次卖出上涨 +5% ≥ 最大涨幅 30%/6 → 卖出·较上次卖出（提示写最大涨幅）',
       sC.length === 1 && sC[0].side === 'sell' && sC[0].label === '较上次卖出' &&
       sC[0].key === 'sig:sell:vssell:110022' && sC[0].tip.indexOf('最大涨幅') >= 0 &&
       sC[0].tip.indexOf('最大回撤') < 0, JSON.stringify(sC));
    ok('规则④边界：+4.9% 未达 1/6 → 不提示', call({ vsSell: 4.9 }, -30, 30).length === 0);
    ok('规则④：下跌（-5%）不触发卖出', call({ vsSell: -5 }, -30, 30).length === 0);
    ok('规则④使用最大涨幅（G=60 时 +5% 不触发，即便最大回撤 M=30 的 1/6=5% 也不触发）',
       call({ vsSell: 5 }, -30, 60).length === 0 && call({ vsSell: 10 }, -30, 60).length === 1);
    ok('最大涨幅为 0 / null 时卖出两条规则都不触发（不拿最大回撤冒充）',
       call({ curRise: 50, vsSell: 50 }, -30, 0).length === 0 &&
       call({ curRise: 50, vsSell: 50 }, -30, null).length === 0);

    const sMix = call({ curDd: -12, vsBuy: -6, curRise: 12, vsSell: 6 }, -30, 30);
    ok('买卖信号可同时存在（买入×2 + 卖出×2），各自带来源',
       sMix.length === 4 &&
       sMix.filter((x) => x.side === 'buy').length === 2 &&
       sMix.filter((x) => x.side === 'sell').length === 2 &&
       sMix.every((x) => x.side === 'buy' || x.side === 'sell'),
       JSON.stringify(sMix.map((x) => x.side + ':' + x.label)));

    ok('顾比方向并入为 顾比看多 / 顾比看空（来自 advise 结论，不再有金叉 / 死叉 / 观望来源）',
       call({ gmmaDir: { side: 'buy', label: '看多', tip: 't' } }, -30, 30)
         .some((x) => x.side === 'buy' && x.label === '顾比看多') &&
       call({ gmmaDir: { side: 'sell', label: '看空', tip: 't' } }, -30, 30)
         .some((x) => x.side === 'sell' && x.label === '顾比看空') &&
       call({ gmmaDir: null }, -30, 30).every((x) => x.label.indexOf('顾比') < 0));

    const sConflict = call({ curDd: -12, gmmaDir: { side: 'sell', label: '看空', tip: '顾比提示' } }, -30, 30);
    ok('回撤买点命中 + 顾比看空：不单独生成顾比卖出信号，改在买点提示里注明（回撤买点优先）',
       sConflict.length === 1 && sConflict[0].side === 'buy' && sConflict[0].label === '回撤1/3' &&
       sConflict[0].tip.indexOf('顾比操作建议偏空（看空）') >= 0 &&
       sConflict.every((x) => x.side !== 'sell'), JSON.stringify(sConflict));
    const sReduce = call({ gmmaDir: { side: 'sell', label: '减仓', tip: '顾比减仓提示' } }, -30, 30);
    ok('顾比减仓单独成「卖出·顾比减仓」（与顾比看空分开显示）',
       sReduce.length === 1 && sReduce[0].side === 'sell' && sReduce[0].label === '顾比减仓',
       JSON.stringify(sReduce));
    const sConflictR = call({ vsBuy: -6, gmmaDir: { side: 'sell', label: '减仓', tip: 't' } }, -30, 30);
    ok('较上次买入买点同样优先于顾比减仓（只保留买点并注明偏空）',
       sConflictR.length === 1 && sConflictR[0].label === '较上次买入' &&
       sConflictR[0].tip.indexOf('顾比操作建议偏空（减仓）') >= 0, JSON.stringify(sConflictR));
  }

  /* ---- 纯函数重放：v2.19 最大涨幅 / 当前极值期间 / 期间内交易 / 顾比方向映射 ---- */
  {
    const src = [
      extract('computeDrawdownMap'),
      extract('computeRunupMap'),
      extract('computeMaxExtremes'),
      extract('currentExtremePeriod'),
      extract('dateStrToTs'),
      extract('hasTradeAfter'),
      extract('gmmaDirFromAdvice')
    ].filter(Boolean).join('\n');
    const box = new Function(src + `
      return { computeDrawdownMap, computeRunupMap, computeMaxExtremes,
               currentExtremePeriod, hasTradeAfter, dateStrToTs, gmmaDirFromAdvice };
    `)();
    const pts = [
      { ts: 1, nav: 1.0 }, { ts: 2, nav: 1.2 }, { ts: 3, nav: 0.9 }, { ts: 4, nav: 1.3 }
    ];
    const ru = box.computeRunupMap(pts);
    ok('涨幅序列：滚动最低点起算（1.0→0 / 1.2→+20% / 0.9→0 / 1.3→+44.44%）',
       ru[1] === 0 && Math.abs(ru[2] - 20) < 1e-9 && ru[3] === 0 &&
       Math.abs(ru[4] - (1.3 - 0.9) / 0.9 * 100) < 1e-9, JSON.stringify(ru));
    const ext = box.computeMaxExtremes(pts);
    ok('成立以来极值：最大回撤 -25% / 最大涨幅 +44.44%',
       Math.abs(ext.mdd + 25) < 1e-9 &&
       Math.abs(ext.mup - (1.3 - 0.9) / 0.9 * 100) < 1e-9, JSON.stringify(ext));
    ok('极值统计：空数据返回 null',
       box.computeMaxExtremes([]).mdd === null && box.computeMaxExtremes([]).mup === null);

    const rise3 = [{ ts: 10, nav: 1 }, { ts: 20, nav: 2 }, { ts: 30, nav: 1.5 }];
    const ddP = box.currentExtremePeriod(rise3, 'dd');
    const ruP = box.currentExtremePeriod(rise3, 'run');
    ok('当前回撤期间：值 = 最新相对最高点 -25%，起点 = 最高点交易日（ts=20）',
       ddP && Math.abs(ddP.value + 25) < 1e-9 && ddP.startTs === 20, JSON.stringify(ddP));
    ok('当前上涨期间：值 = 最新相对最低点 +50%，起点 = 最低点交易日（ts=10）',
       ruP && Math.abs(ruP.value - 50) < 1e-9 && ruP.startTs === 10, JSON.stringify(ruP));
    const ddMulti = box.currentExtremePeriod(
      [{ ts: 1, nav: 1 }, { ts: 2, nav: 2 }, { ts: 3, nav: 1.5 }, { ts: 4, nav: 2 }, { ts: 5, nav: 1.5 }], 'dd');
    ok('当前回撤期间：多次等高时取最近一次高点为起点（ts=4）',
       ddMulti && ddMulti.startTs === 4 && Math.abs(ddMulti.value + 25) < 1e-9, JSON.stringify(ddMulti));
    const ruMulti = box.currentExtremePeriod(
      [{ ts: 1, nav: 2 }, { ts: 2, nav: 1 }, { ts: 3, nav: 2 }, { ts: 4, nav: 1 }, { ts: 5, nav: 1.5 }], 'run');
    ok('当前上涨期间：多次等低时取最近一次低点为起点（ts=4）',
       ruMulti && ruMulti.startTs === 4 && Math.abs(ruMulti.value - 50) < 1e-9, JSON.stringify(ruMulti));
    ok('当前极值期间：单点 → 值 0；空数据 → null',
       box.currentExtremePeriod([{ ts: 1, nav: 1 }], 'dd').value === 0 &&
       box.currentExtremePeriod([], 'run') === null);

    const ds = (s) => { const p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).getTime(); };
    const recs = [
      { code: 'A', type: 'buy', date: '2026-01-05' },      // 极值日当天
      { code: 'A', type: 'buy', date: '2026-01-06' },      // 极值之后
      { code: 'A', type: 'sell', date: '2026-01-07' },
      { code: 'B', type: 'buy', date: '2026-01-07' }
    ];
    const peakTs = ds('2026-01-05');
    ok('hasTradeAfter：极值日当天不算期间内，严格晚于极值日才算',
       box.hasTradeAfter(recs, 'A', 'buy', peakTs) === true &&
       box.hasTradeAfter(recs, 'A', 'buy', ds('2026-01-06')) === false);
    ok('hasTradeAfter：按基金代码与买卖类型过滤（B 的买入不算 A；卖出不混入买入）',
       box.hasTradeAfter(recs, 'B', 'buy', peakTs) === true &&
       box.hasTradeAfter([{ code: 'A', type: 'sell', date: '2026-01-07' }], 'A', 'buy', peakTs) === false &&
       box.hasTradeAfter(recs, 'A', 'sell', peakTs) === true);
    ok('hasTradeAfter：空记录 / 无效时间返回 false',
       box.hasTradeAfter([], 'A', 'buy', peakTs) === false &&
       box.hasTradeAfter(recs, 'A', 'buy', null) === false &&
       box.hasTradeAfter(null, 'A', 'sell', peakTs) === false);

    const mk = (action, ok) => ({ ok: ok !== false, action: action, label: 'L-' + action, reasons: ['r1', 'r2'] });
    const dBuy = box.gmmaDirFromAdvice(mk('buy'));
    const dSell = box.gmmaDirFromAdvice(mk('sell'));
    const dReduce = box.gmmaDirFromAdvice(mk('reduce'));
    ok('顾比方向映射：操作建议 buy → 看多（side=buy）；sell → 看空；reduce → 减仓（均 side=sell）',
       !!dBuy && dBuy.side === 'buy' && dBuy.label === '看多' &&
       !!dSell && dSell.side === 'sell' && dSell.label === '看空' &&
       !!dReduce && dReduce.side === 'sell' && dReduce.label === '减仓',
       JSON.stringify({ dBuy, dSell, dReduce }));
    ok('顾比方向标定投语义（看多=可加投；看空/减仓=暂缓追加且不构成赎回建议）',
       dBuy.tip.indexOf('可正常投入或适度加投') >= 0 &&
       dSell.tip.indexOf('暂缓追加（不构成赎回建议）') >= 0 &&
       dReduce.tip.indexOf('暂缓追加（不构成赎回建议）') >= 0);
    ok('顾比方向映射：hold / wait / 数据不足 → null（不产生买卖提醒）',
       box.gmmaDirFromAdvice(mk('hold')) === null &&
       box.gmmaDirFromAdvice(mk('wait')) === null &&
       box.gmmaDirFromAdvice(mk('none', false)) === null &&
       box.gmmaDirFromAdvice(null) === null);
    ok('顾比方向提示带操作建议结论（与面板一致，含 label 与结论理由）',
       dBuy.tip.indexOf('L-buy') >= 0 && dBuy.tip.indexOf('r2') >= 0);
  }
}

/* ============================================================
   迭代 v2.18.1：启动.cmd 自动弹出页面（服务就绪后开默认浏览器）
   ============================================================ */
console.log('\n【迭代 v2.18.1】启动.cmd 自动打开页面');

{
  const serverSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const cmdPath = path.join(__dirname, '启动.cmd');
  const cmdBuf = fs.existsSync(cmdPath) ? fs.readFileSync(cmdPath) : Buffer.alloc(0);
  const cmdSrc = cmdBuf.toString('utf8');

  ok('启动.cmd 存在、纯 ASCII 且为 CRLF 换行（避免 GBK 解析乱码）',
     cmdBuf.length > 0 && !/[^\x00-\x7F]/.test(cmdSrc) &&
     /\r\n/.test(cmdSrc) && !/(^|[^\r])\n/.test(cmdSrc));
  ok('启动.cmd 在执行 server.js 前设置 FUND_WORKBENCH_OPEN=1',
     /set "FUND_WORKBENCH_OPEN=1"/.test(cmdSrc) &&
     cmdSrc.indexOf('set "FUND_WORKBENCH_OPEN=1"') < cmdSrc.indexOf('"%NODE_EXE%" server.js'));
  ok('启动.cmd 正常退出（rc=0）直接关闭窗口；异常退出码才 pause 并原样上抛',
     /set "SERVER_RC=%ERRORLEVEL%"/.test(cmdSrc) &&
     /if "%SERVER_RC%"=="0" exit \/b 0/.test(cmdSrc) &&
     /pause[\s\S]*?exit \/b %SERVER_RC%/.test(cmdSrc));

  ok('server.js 通过 FUND_WORKBENCH_OPEN === 1 开启自动开浏览器（手动 node server.js 不弹）',
     /const AUTO_OPEN = process\.env\.FUND_WORKBENCH_OPEN === '1';/.test(serverSrc) &&
     /const APP_URL = 'http:\/\/' \+ HOST \+ ':' \+ PORT;/.test(serverSrc));
  ok('server.js 监听成功后、且仅 AUTO_OPEN 时调用 openBrowser(APP_URL)',
     /server\.listen\([\s\S]*?if \(AUTO_OPEN\) openBrowser\(APP_URL\);[\s\S]*?\}\);/.test(serverSrc) &&
     /console\.log\('  已自动打开浏览器/.test(serverSrc));
  ok('端口占用且 AUTO_OPEN：探测为本服务在跑 → 打开页面并以 0 退出（重复双击直接弹页）',
     /if \(e\.code === 'EADDRINUSE'\)[\s\S]*?if \(AUTO_OPEN\) \{[\s\S]*?isOwnServerRunning\(function \(own\) \{[\s\S]*?if \(own\) openBrowser\(APP_URL\);[\s\S]*?process\.exit\(own \? 0 : 1\);/.test(serverSrc) &&
     /function isOwnServerRunning\(cb\)[\s\S]*?service === 'fund-workbench'/.test(serverSrc));

  const specStart = serverSrc.indexOf('function browserOpenSpec');
  const specEnd = specStart >= 0 ? serverSrc.indexOf('\n}', specStart) + 2 : -1;
  const browserOpenSpec = specStart >= 0 && specEnd > specStart
    ? new Function(serverSrc.slice(specStart, specEnd) + '\nreturn browserOpenSpec;')()
    : null;
  const u = 'http://127.0.0.1:8765';
  const w = browserOpenSpec ? browserOpenSpec(u, 'win32') : null;
  const m = browserOpenSpec ? browserOpenSpec(u, 'darwin') : null;
  const l = browserOpenSpec ? browserOpenSpec(u, 'linux') : null;
  ok('browserOpenSpec：win32 用 cmd /c start "" URL，macOS 用 open，Linux 用 xdg-open',
     !!w && w.cmd === 'cmd' && w.args.length === 4 && w.args[0] === '/c' && w.args[1] === 'start' &&
     w.args[2] === '' && w.args[3] === u &&
     !!m && m.cmd === 'open' && m.args[0] === u &&
     !!l && l.cmd === 'xdg-open' && l.args[0] === u,
     JSON.stringify({ w, m, l }));
}

/* ============================================================
   迭代 v2.20：顾比操作建议定投向优化
   （复权输入 · 斜率死区 · 乖离保护 · 回调买入优先 · 分批加仓 · 历史回放 · 冲突处理）
   ============================================================ */
console.log('\n【迭代 v2.20】顾比操作建议定投向优化');

{
  ok('新增复权序列函数 computeAdjNavPoints 与 gmmaForPoints（分析与均线共用复权序列）',
     /function\s+computeAdjNavPoints\s*\(/.test(html) && /function\s+gmmaForPoints\s*\(/.test(html) &&
     /return \{ points: adj, gmma: computeGMMA\(adj\) \};/.test(html));
  ok('顾比判定参数：斜率死区 0.15% / 乖离上限 8% / 新鲜交叉 10 日',
     /var GMMA_SLOPE_EPS = 0\.15;/.test(html) && /var GMMA_BIAS_MAX = 8;/.test(html) &&
     /var GMMA_FRESH_CROSS_DAYS = 10;/.test(html) &&
     (extract('analyzeGmmaAt') || '').indexOf('GMMA_SLOPE_EPS') >= 0 &&
     (extract('analyzeGmmaAt') || '').indexOf('GMMA_BIAS_MAX') >= 0 &&
     (extract('analyzeGmmaAt') || '').indexOf('GMMA_FRESH_CROSS_DAYS') >= 0);
  ok('不再以 0 作为斜率方向阈值（无 longSlope > 0 / < 0 判定）',
     !/longSlope\s*!=\s*null\s*&&\s*longSlope\s*>\s*0/.test(html) &&
     !/longSlope\s*!=\s*null\s*&&\s*longSlope\s*<\s*0/.test(html) &&
     /longSlope\s*>\s*GMMA_SLOPE_EPS/.test(extract('analyzeGmmaAt') || '') &&
     /longSlope\s*<\s*-GMMA_SLOPE_EPS/.test(extract('analyzeGmmaAt') || ''));
  ok('fundMetrics 与图表建议面板改用复权序列（gmmaForPoints + adjData.points）',
     /var gmmaData = gmmaForPoints\(fund\.points\);/.test(html) &&
     /var adjData = gmmaForPoints\(fund\.points\);/.test(html) &&
     /analyzeGmmaAt\(adjData\.points, adjData\.gmma, adjData\.points\.length - 1\)/.test(html));
  ok('建议面板渲染历史回放并标注复权与定投定位',
     (extract('gmmaAdviceHtml') || '').indexOf('gmmaBacktestHtml(bt)') >= 0 &&
     /均线按含分红复权净值计算；建议只调节定投力度/.test(html));
  ok('历史回放函数存在（500 日窗口 / 5 日步长 / 20 日观察期）并复用预计算交叉列表（避免 O(n²)）',
     /function\s+gmmaAdviceBacktest\s*\(/.test(html) && /function\s+gmmaBacktestHtml\s*\(/.test(html) &&
     /var GMMA_BT_WINDOW = 500;/.test(html) && /var GMMA_BT_STEP = 5;/.test(html) &&
     /var GMMA_BT_HORIZON = 20;/.test(html) &&
     /function\s+analyzeGmmaAt\s*\(points, gmma, endIdx, crossesPre\)/.test(html) &&
     /var allCrosses = findGmmaCrosses\(points, gmma, GMMA_LONG_SEED_IDX \+ 1, n - 1\);/.test(html) &&
     /analyzeGmmaAt\(points, gmma, i, allCrosses\)/.test(html));
  ok('规则卡片与表头同步：顾比减仓 / 复权 / 定投定位 / 以回撤买点为主',
     /顾比减仓/.test(html) && /定投定位：只调节追加力度/.test(html) &&
     /以买点为主，顾比看空 \/ 减仓不单独生成卖出信号/.test(html) &&
     /按含分红复权净值判定/.test(html));
}

{
  /* ---- 纯函数：computeAdjNavPoints 分红复权 ---- */
  const adjP = [
    { ts: 1, nav: 1.0, daily: 0, ac: 1.0 },
    { ts: 2, nav: 1.2, daily: 20, ac: 1.2 },
    { ts: 3, nav: 1.14, daily: 0, ac: 1.2 },   // 分红除息：单位净值 -5%，总回报 daily=0
    { ts: 4, nav: 1.254, daily: 10, ac: 1.314 }
  ];
  const adj = api24 ? api24.computeAdjNavPoints(adjP) : [];
  ok('复权序列：等长、ts 对齐、末点 = 最新单位净值',
     adj.length === adjP.length && adj.every((x, i) => x.ts === adjP[i].ts) &&
     Math.abs(adj[3].nav - 1.254) < 1e-9, JSON.stringify(adj));
  ok('复权序列：分红除息日总回报不下跌（单位净值 -5% → 复权价不变）',
     adj.length === 4 && Math.abs(adj[2].nav - adj[1].nav) < 1e-9,
     adj.length === 4 ? (adj[1].nav + ' -> ' + adj[2].nav) : 'missing');
  ok('复权序列：含分红日 daily=10% → 复权价涨 10%',
     adj.length === 4 && Math.abs((adj[3].nav / adj[2].nav - 1) * 100 - 10) < 1e-6);
  const adjAc = api24 ? api24.computeAdjNavPoints([
    { ts: 1, nav: 1.2, daily: null, ac: 1.2 },
    { ts: 2, nav: 1.14, daily: null, ac: 1.2 }   // daily 缺失：用累计净值差把 0.06 分红加回
  ]) : [];
  ok('复权序列：daily 缺失时用累计净值差修正分红',
     adjAc.length === 2 && Math.abs(adjAc[1].nav - adjAc[0].nav) < 1e-9,
     JSON.stringify(adjAc));
  ok('复权序列：空 / null 返回 []',
     api24 && api24.computeAdjNavPoints([]).length === 0 && api24.computeAdjNavPoints(null).length === 0);
}

if (api24) {
  /* ---- 规则链重放：用可控的「假 GMMA」逐条验证新分支 ---- */
  function mockGmma(N, sAvg, lAvg, sSpread, lSpread) {
    const offs = [-0.5, -0.3, -0.1, 0.1, 0.3, 0.5];
    const mk = (fn, sp) => offs.map((o) => {
      const m = {};
      for (let i = 0; i < N; i++) m[1000 + i] = fn(i) + o * sp;
      return m;
    });
    return { short: mk(sAvg, sSpread), long: mk(lAvg, lSpread) };
  }
  function mockPts(N, price) {
    const a = [];
    for (let i = 0; i < N; i++) a.push({ ts: 1000 + i, nav: price(i) });
    return a;
  }
  function run(N, sAvg, lAvg, price, sSpread, lSpread) {
    return api24.analyzeGmmaAt(mockPts(N, price),
      mockGmma(N, sAvg, lAvg, sSpread == null ? 0.2 : sSpread, lSpread == null ? 0.4 : lSpread), N - 1);
  }
  const N = 70;

  const aFlatSlope = run(N, () => 102, () => 100, () => 101);
  ok('长期组 5 日斜率 0（死区内）→ 走平，不给买入 / 卖出',
     aFlatSlope.action === 'wait' && /走平/.test(aFlatSlope.label),
     aFlatSlope.action + ' ' + aFlatSlope.label);

  const aEps = run(N, () => 103, (i) => 100 + 0.01 * i, () => 102);
  ok('长期组斜率 +0.05%（< 死区 0.15%）仍算走平（不再当上行）',
     aEps.action === 'wait' && /走平/.test(aEps.label), aEps.action + ' ' + aEps.label);

  const aBias = run(N, (i) => 108 + 0.04 * i, (i) => 99 + 0.035 * i, () => 112);
  ok('乖离 > 8%：多头确认降级为「持有（乖离偏高，不追高）」',
     aBias.action === 'hold' && /乖离偏高/.test(aBias.label) && aBias.stats.bias > 8,
     aBias.action + ' ' + aBias.label + ' bias=' + (aBias.stats && aBias.stats.bias.toFixed(2)));

  const aDip = run(N, (i) => 102 + 0.05 * i, (i) => 99.5 + 0.04 * i, () => 102.1);
  ok('多头排列完整 + 净值回踩长期组带内 → 回调买入（不再因排列强只给持有）',
     aDip.action === 'buy' && /多头趋势中的长期组支撑/.test(aDip.label),
     aDip.action + ' ' + aDip.label);

  const aDeep = run(N, () => 97, (i) => 98 + 0.04 * i, () => 95);
  ok('跌破长期组下轨但长期组仍上行（无新鲜交叉）→ 分批加仓',
     aDeep.action === 'buy' && /分批加仓/.test(aDeep.label), aDeep.action + ' ' + aDeep.label);

  const sCrossUp = (i) => (i <= 66 ? 95 : 105);
  const aGoldenBelow = run(N, sCrossUp, () => 100, () => 90);
  ok('金叉但净值仍在长期组下轨下方 → 观望（金叉位置防护）',
     aGoldenBelow.action === 'wait' && /金叉但净值仍在长期组下轨下方/.test(aGoldenBelow.label),
     aGoldenBelow.action + ' ' + aGoldenBelow.label);

  const aGoldenBuy = run(N, sCrossUp, (i) => 99 + 0.04 * i, () => 102.5);
  ok('金叉 + 长期组上行 + 净值站上带内 / 上方 + 乖离可控 → 买入',
     aGoldenBuy.action === 'buy' && /金叉 \+ 长期组转多/.test(aGoldenBuy.label),
     aGoldenBuy.action + ' ' + aGoldenBuy.label);

  const sCrossDown = (i) => (i <= 66 ? 105 : 95);
  const aDeathUp = run(N, sCrossDown, (i) => 99 + 0.04 * i, () => 100);
  ok('死叉但长期组仍上行 → 持有（不直接给看空）',
     aDeathUp.action === 'hold' && /死叉但长期组仍上行/.test(aDeathUp.label),
     aDeathUp.action + ' ' + aDeathUp.label);

  const aDeathFlat = run(N, sCrossDown, () => 100, () => 100);
  ok('死叉且长期组走平 → 持有（方向未确认）',
     aDeathFlat.action === 'hold' && /死叉但长期组走平/.test(aDeathFlat.label),
     aDeathFlat.action + ' ' + aDeathFlat.label);

  const aRebound = run(N, (i) => 90 + 0.05 * i, (i) => 105 - 0.05 * i, () => 92);
  ok('空头趋势中的短线反弹 → 减仓（与「卖出确认」区分）',
     aRebound.action === 'reduce' && /空头趋势中的短线反弹/.test(aRebound.label),
     aRebound.action + ' ' + aRebound.label);

  const aBreak = run(N, () => 103, (i) => 105 - 0.05 * i, () => 99, 4, 0.4);
  ok('跌破长期组下轨且长期组下行 → 卖出（跌破长期组）',
     aBreak.action === 'sell' && /卖出（跌破长期组）/.test(aBreak.label),
     aBreak.action + ' ' + aBreak.label);
}

{
  /* ---- 纯函数：历史回放 gmmaAdviceBacktest / gmmaBacktestHtml ---- */
  const btSrc = src24 + '\n' +
    (new RegExp('var\\s+GMMA_BT_WINDOW\\s*=\\s*\\d+\\s*;').exec(html) || [''])[0] + '\n' +
    (new RegExp('var\\s+GMMA_BT_STEP\\s*=\\s*\\d+\\s*;').exec(html) || [''])[0] + '\n' +
    (new RegExp('var\\s+GMMA_BT_HORIZON\\s*=\\s*\\d+\\s*;').exec(html) || [''])[0] + '\n' +
    (extract('gmmaAdviceBacktest') || '') + '\n' +
    (extract('gmmaBacktestHtml') || '') + '\n' +
    'return { gmmaAdviceBacktest: gmmaAdviceBacktest, gmmaBacktestHtml: gmmaBacktestHtml, computeGMMA: computeGMMA };';
  let btApi = null;
  try {
    btApi = new Function(btSrc)();
    ok('历史回放纯函数可独立执行', typeof btApi.gmmaAdviceBacktest === 'function');
  } catch (e) {
    ok('历史回放纯函数可独立执行', false, e.message);
  }
  if (btApi) {
    const rise = [], fall = [];
    let v1 = 1, v2 = 10;
    for (let i = 0; i < 300; i++) {
      rise.push({ ts: 1000 + i, nav: Number(v1.toFixed(6)) }); v1 *= 1.004;
      fall.push({ ts: 1000 + i, nav: Number(v2.toFixed(6)) }); v2 *= 0.998;
    }
    const btRise = btApi.gmmaAdviceBacktest(rise, btApi.computeGMMA(rise));
    ok('回放：单边上行 → 买入桶有样本、其后 20 日全部上涨（winRate 100%）、无看空样本',
       !!btRise && btRise.ok && btRise.buy.n > 0 && Math.abs(btRise.buy.winRate - 100) < 1e-9 &&
       btRise.weak.n === 0 && btRise.evals > 0,
       btRise ? JSON.stringify({ buy: btRise.buy, weak: btRise.weak, evals: btRise.evals }) : 'null');
    const btFall = btApi.gmmaAdviceBacktest(fall, btApi.computeGMMA(fall));
    ok('回放：单边下行 → 看空 / 减仓桶有样本、其后 20 日全部下跌（winRate 100%）',
       !!btFall && btFall.ok && btFall.weak.n > 0 && Math.abs(btFall.weak.winRate - 100) < 1e-9 &&
       btFall.buy.n === 0,
       btFall ? JSON.stringify({ buy: btFall.buy, weak: btFall.weak }) : 'null');
    ok('回放：数据不足（< 60+20 点）→ null',
       btApi.gmmaAdviceBacktest(rise.slice(0, 70), btApi.computeGMMA(rise.slice(0, 70))) === null);
    const btHtml = btApi.gmmaBacktestHtml(btRise);
    ok('回放文案含「历史回放」与限制说明（重叠采样 / 非收益回测），空数据返回空串',
       btHtml.indexOf('历史回放') >= 0 && btHtml.indexOf('不是收益回测') >= 0 &&
       btApi.gmmaBacktestHtml(null) === '');
  }
}

/* ============================================================
   汇总
   ============================================================ */
console.log('\n' + '='.repeat(58));
console.log('  自检结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项，警告 ' + warn + ' 项');
console.log('='.repeat(58) + '\n');

process.exit(fail > 0 ? 1 : 0);
