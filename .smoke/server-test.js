/**
 * 服务端契约测试（不依赖 jsdom）
 *
 * 用隔离的数据目录启动真实 server.js，验证：
 *   1. 旧版 store.json 自动拆分迁移（记录 / 净值缓存，原文件改名保留）
 *   2. rev 并发控制（rev 不匹配 → 409，不静默覆盖）
 *   3. 损坏文件被隔离保留，绝不被覆盖
 *   4. 写入前快照生成
 *   5. 访问控制（Host / Origin 校验，无通配 CORS）
 *   6. 净值缓存单只增删、静态资源防目录穿越、参数校验
 *
 * 用法：node .smoke/server-test.js
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const WS = path.resolve(__dirname, '..');
const PORT = 8799;
const TMP = path.join(__dirname, 'tmp-server');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (detail ? ' → ' + detail : '')); }
}
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function req(method, pathname, body, headers) {
  return new Promise((resolve) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data != null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers: h }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, body: raw, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, headers: {}, body: String(e.message), json: null }));
    if (data != null) r.write(data);
    r.end();
  });
}

function rmrf(p) {
  if (!fs.existsSync(p)) return;
  fs.rmSync(p, { recursive: true, force: true });
}

(async function main() {
  console.log('\n' + '='.repeat(58));
  console.log('  服务端契约测试');
  console.log('='.repeat(58));

  rmrf(TMP);
  fs.mkdirSync(TMP, { recursive: true });

  /* ---------- 造一份旧版单文件数据 ---------- */
  const ts = (s) => new Date(s + 'T00:00:00').getTime();
  const legacy = {
    version: 1,
    funds: {
      '110022': {
        code: '110022',
        name: '易方达消费行业股票',
        points: [
          { ts: ts('2026-01-01'), nav: 1.0, daily: 0 },
          { ts: ts('2026-01-02'), nav: 1.1, daily: 10 },
        ],
        acPoints: [
          { ts: ts('2026-01-01'), nav: 1.5 },
          { ts: ts('2026-01-02'), nav: 1.6 },
        ],
        full: true,
        inceptionTs: ts('2026-01-01'),
      },
    },
    records: [
      { id: 'r1', code: '110022', type: 'buy', date: '2026-01-01', amount: 1000, note: '旧数据' },
      { id: 'r2', code: '110022', type: 'sell', date: '2026-01-02', amount: 200, note: '' },
    ],
    currentCode: '110022',
    fundOrder: ['110022'],
    fundPinned: {},
    fundSort: { key: '', dir: 'desc' },
    savedAt: Date.now(),
  };
  fs.writeFileSync(path.join(TMP, 'store.json'), JSON.stringify(legacy), 'utf8');

  /* ---------- 启动服务 ---------- */
  const child = spawn(process.execPath, [path.join(WS, 'server.js')], {
    cwd: WS,
    env: Object.assign({}, process.env, {
      FUND_WORKBENCH_PORT: String(PORT),
      FUND_WORKBENCH_DATA_DIR: TMP,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });

  let up = false;
  for (let i = 0; i < 40; i++) {
    const r = await req('GET', '/api/ping');
    if (r.status === 200) { up = true; break; }
    await wait(150);
  }
  check('服务可启动并响应 /api/ping', up, out.slice(0, 200));
  if (!up) { child.kill(); process.exit(1); }

  /* ---------- 1. 迁移 ---------- */
  console.log('\n【1】旧版 store.json 拆分迁移');
  const recFile = path.join(TMP, 'records.json');
  const navFile = path.join(TMP, 'navCache.json');
  check('生成 records.json', fs.existsSync(recFile));
  check('生成 navCache.json', fs.existsSync(navFile));
  check('旧 store.json 已改名保留（不删除）',
        !fs.existsSync(path.join(TMP, 'store.json')) &&
        fs.readdirSync(TMP).some((f) => f.indexOf('store.json.migrated-') === 0),
        fs.readdirSync(TMP).join(','));
  const migRec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
  check('记录迁移完整（2 条）', migRec.records.length === 2, 'records=' + migRec.records.length);
  check('迁移后 rev 已初始化为 1', migRec.rev === 1, 'rev=' + migRec.rev);
  const migNav = JSON.parse(fs.readFileSync(navFile, 'utf8'));
  const migFund = migNav.funds['110022'];
  check('净值迁移完整（2 个点）', migFund && migFund.points.length === 2);
  check('acPoints 已按时间戳合并为每点 ac 字段',
        !!migFund && migFund.points[0].ac === 1.5 && migFund.points[1].ac === 1.6,
        migFund ? JSON.stringify(migFund.points) : 'null');

  /* ---------- 2. rev 并发控制 ---------- */
  console.log('\n【2】rev 并发控制');
  const g1 = await req('GET', '/api/store');
  check('GET /api/store 返回 rev', g1.status === 200 && g1.json.ok === true && typeof g1.json.rev === 'number',
        JSON.stringify(g1.json && g1.json.rev));
  const curRev = g1.json.rev;

  const stale = await req('POST', '/api/store', { rev: curRev - 5, records: [] });
  check('陈旧 rev → 409 冲突（不静默覆盖）',
        stale.status === 409 && stale.json && stale.json.conflict === true,
        'status=' + stale.status + ' body=' + stale.body.slice(0, 120));
  check('冲突响应带回服务端最新数据', !!(stale.json && stale.json.data && stale.json.data.records.length === 2));

  const ok = await req('POST', '/api/store', {
    rev: curRev, records: legacy.records.slice(), currentCode: '110022',
    fundOrder: ['110022'], fundPinned: {}, fundSort: { key: '', dir: 'desc' },
    dismissedTodos: { 'stale:110022': '1757520000000' },
  });
  check('正确 rev → 保存成功且 rev+1',
        ok.status === 200 && ok.json.ok === true && ok.json.rev === curRev + 1,
        'status=' + ok.status + ' ' + ok.body.slice(0, 120));

  const bad = await req('POST', '/api/store', { records: 'not-an-array' });
  check('records 非数组 → 400', bad.status === 400, 'status=' + bad.status);

  /* ---------- 2c. 待办忽略记录（dismissedTodos） ---------- */
  console.log('\n【2c】待办忽略记录持久化');
  const g2 = await req('GET', '/api/store');
  check('保存后能读回忽略记录（白名单未丢弃）',
        !!(g2.json.data.dismissedTodos && g2.json.data.dismissedTodos['stale:110022'] === '1757520000000'),
        JSON.stringify(g2.json.data.dismissedTodos));

  const dirty = await req('POST', '/api/store', {
    rev: g2.json.rev, records: legacy.records.slice(),
    dismissedTodos: { 'stale:110022': 12345, 'dip:110022': null, '': 'x', 'notfull:110026': 'ok', n: 0 },
  });
  check('含脏值的忽略记录可保存（不报错）', dirty.status === 200, 'status=' + dirty.status);
  const g3 = await req('GET', '/api/store');
  const dt = g3.json.data.dismissedTodos || {};
  check('脏值已归一：只保留有效字符串键值（null / 空键丢弃）',
        dt['stale:110022'] === '12345' && dt['notfull:110026'] === 'ok' &&
        dt['dip:110022'] === undefined && dt[''] === undefined && dt['n'] === '0',
        JSON.stringify(dt));

  const noDt = await req('POST', '/api/store', { rev: g3.json.rev, records: legacy.records.slice() });
  const g4 = await req('GET', '/api/store');
  check('缺省时回落为空对象（旧版数据兼容）',
        noDt.status === 200 && !!g4.json.data.dismissedTodos &&
        Object.keys(g4.json.data.dismissedTodos).length === 0,
        JSON.stringify(g4.json.data.dismissedTodos));

  /* ---------- 2d. 自定义类别（categories / fundCat） ---------- */
  console.log('\n【2d】自定义类别持久化');
  const saveCats = await req('POST', '/api/store', {
    rev: g4.json.rev, records: legacy.records.slice(),
    categories: [{ id: 'c1', name: '宽基' }, { id: 'c2', name: '行业' }],
    fundCat: { '110022': 'c1' },
  });
  check('保存自定义类别与基金归类（不报错）', saveCats.status === 200, 'status=' + saveCats.status);
  const g5 = await req('GET', '/api/store');
  check('类别可读回（顺序与名称保持不变）',
        Array.isArray(g5.json.data.categories) && g5.json.data.categories.length === 2 &&
        g5.json.data.categories[0].id === 'c1' && g5.json.data.categories[1].name === '行业',
        JSON.stringify(g5.json.data.categories));
  check('基金 → 类别映射可读回',
        !!(g5.json.data.fundCat && g5.json.data.fundCat['110022'] === 'c1'),
        JSON.stringify(g5.json.data.fundCat));

  const dirtyCat = await req('POST', '/api/store', {
    rev: g5.json.rev, records: legacy.records.slice(),
    categories: [
      { id: 'c1', name: '  宽基  ' },
      { id: 'c1', name: '重复 id 应被丢弃' },
      { id: 'c2', name: '   ' },
      { id: 'c3', name: '一二三四五六七八九十一二三' },
      { name: '没有 id' },
      'not-an-object',
      null,
    ],
    fundCat: { '110022': 'c9', '110026': 'c1', 'dead': null, '': 'c1' },
  });
  check('含脏值的类别数据可保存（不报错）', dirtyCat.status === 200, 'status=' + dirtyCat.status);
  const g6 = await req('GET', '/api/store');
  const gc = g6.json.data.categories || [];
  check('重复 id / 空名 / 无 id / 非对象一律丢弃',
        gc.length === 2 && gc[0].id === 'c1' && gc[1].id === 'c3',
        JSON.stringify(gc));
  check('类别名去首尾空白', gc.length === 2 && gc[0].name === '宽基', JSON.stringify(gc[0] || null));
  check('类别名超长截断到 12 字',
        gc.length === 2 && gc[1].name.length === 12, gc.length === 2 ? gc[1].name : 'n/a');
  const gfc = g6.json.data.fundCat || {};
  check('悬空映射（指向已删类别）与空键被丢弃，有效映射保留',
        gfc['110022'] === undefined && gfc['110026'] === 'c1' &&
        gfc['dead'] === undefined && gfc[''] === undefined,
        JSON.stringify(gfc));

  const manyCats = [];
  for (let i = 0; i < 40; i++) manyCats.push({ id: 'x' + i, name: '类' + i });
  const saveMany = await req('POST', '/api/store', {
    rev: g6.json.rev, records: legacy.records.slice(), categories: manyCats,
  });
  const g7 = await req('GET', '/api/store');
  check('类别数量上限 30（超出部分丢弃）',
        saveMany.status === 200 && g7.json.data.categories.length === 30,
        'n=' + (g7.json.data.categories ? g7.json.data.categories.length : 'null'));

  const noCats = await req('POST', '/api/store', { rev: g7.json.rev, records: legacy.records.slice() });
  const g8 = await req('GET', '/api/store');
  check('缺省时回落为空数组 / 空对象（旧版数据兼容）',
        noCats.status === 200 && Array.isArray(g8.json.data.categories) &&
        g8.json.data.categories.length === 0 && !!g8.json.data.fundCat &&
        Object.keys(g8.json.data.fundCat).length === 0,
        JSON.stringify(g8.json.data.categories) + ' / ' + JSON.stringify(g8.json.data.fundCat));

  /* ---------- 2e. 分组收起状态（catCollapsed） ---------- */
  console.log('\n【2e】分组收起状态持久化');
  const saveCollapsed = await req('POST', '/api/store', {
    rev: g8.json.rev, records: legacy.records.slice(),
    categories: [{ id: 'c1', name: '宽基' }, { id: 'c2', name: '行业' }],
    fundCat: { '110022': 'c1' },
    catCollapsed: { c1: true, '': true, gone: true, c2: 'yes', c3: 1, c4: false },
  });
  check('保存分组收起状态（不报错）', saveCollapsed.status === 200, 'status=' + saveCollapsed.status);
  const g9 = await req('GET', '/api/store');
  const cc = g9.json.data.catCollapsed || {};
  check('收起状态可读回：true 保留、未分类组的空串键放行',
        cc['c1'] === true && cc[''] === true, JSON.stringify(cc));
  check('失效分组与非 true 值一律丢弃（字符串 / 数字 / false / 已删类别）',
        cc['gone'] === undefined && cc['c2'] === undefined &&
        cc['c3'] === undefined && cc['c4'] === undefined,
        JSON.stringify(cc));

  const noCc = await req('POST', '/api/store', { rev: g9.json.rev, records: legacy.records.slice() });
  const g10 = await req('GET', '/api/store');
  check('缺省时收起状态回落为空对象（旧版数据兼容）',
        noCc.status === 200 && !!g10.json.data.catCollapsed &&
        Object.keys(g10.json.data.catCollapsed).length === 0,
        JSON.stringify(g10.json.data.catCollapsed));

  /* ---------- 2f. v2.17：每基金最大回撤参照（mddRefs）与信号忽略（signalDismissed） ---------- */
  console.log('\n【2f】最大回撤参照（mddRefs）与信号忽略（signalDismissed）');
  {
    const saveRefs = await req('POST', '/api/store', {
      rev: g10.json.rev, records: legacy.records.slice(),
      mddRefs: {
        '110022': 'idx:000300',      // 有效：A 股指数
        '110026': '161725',          // 有效：引用列表里的基金
        '161725': 'current',         // 旧版「当前基金」已下线 → 归一为 self
        '000001': 'self',            // 有效：显式选自身（覆盖自动匹配，v2.17.2 起保留）
        'abc': 'idx:000300',         // 非 6 位基金代码键 → 丢弃
        '__proto__': 'idx:000300',   // 危险键 → 丢弃
        '999999': 'not-a-ref',       // 非法值 → 归一为 self
      },
      signalDismissed: { 'sig:buy:mdd3:110022': '1757520000000', '': 'x', 'k': null },
    });
    check('保存 mddRefs / signalDismissed（不报错）', saveRefs.status === 200, 'status=' + saveRefs.status);
    const g11 = await req('GET', '/api/store');
    const refs = g11.json.data.mddRefs || {};
    check('mddRefs 按基金分别保留（指数 / 基金代码原样读回；旧版 current 归一为 self）',
          refs['110022'] === 'idx:000300' && refs['110026'] === '161725' && refs['161725'] === 'self',
          JSON.stringify(refs));
    check('mddRefs 归一：非 6 位键 / 危险键丢弃；显式 self 与非法值归一为 self 后保留（覆盖自动匹配用）',
          refs['000001'] === 'self' && refs['999999'] === 'self' &&
          refs['abc'] === undefined && !Object.prototype.hasOwnProperty.call(refs, '__proto__') &&
          Object.keys(refs).length === 5, JSON.stringify(refs));
    // 海外指数参照（idx:NDX / idx:INX）与未登记代码：前者保留、后者归一为 self
    const saveUs = await req('POST', '/api/store', {
      rev: g11.json.rev, records: legacy.records.slice(),
      mddRefs: { '110022': 'idx:NDX', '110026': 'idx:INX', '161725': 'idx:XYZ' },
    });
    const g11b = await req('GET', '/api/store');
    const refsUs = g11b.json.data.mddRefs || {};
    check('mddRefs 接受海外指数 idx:NDX / idx:INX，未登记代码 idx:XYZ 归一为 self',
          saveUs.status === 200 && refsUs['110022'] === 'idx:NDX' && refsUs['110026'] === 'idx:INX' &&
          refsUs['161725'] === 'self', JSON.stringify(refsUs));
    const sd = g11.json.data.signalDismissed || {};
    check('signalDismissed 有效键值读回、空键 / null 值丢弃',
          sd['sig:buy:mdd3:110022'] === '1757520000000' && sd[''] === undefined && sd['k'] === undefined,
          JSON.stringify(sd));

    const noRefs = await req('POST', '/api/store', { rev: g11b.json.rev, records: legacy.records.slice() });
    const g12 = await req('GET', '/api/store');
    check('缺省时 mddRefs / signalDismissed 回落为空对象（旧版数据兼容）',
          noRefs.status === 200 && !!g12.json.data.mddRefs &&
          Object.keys(g12.json.data.mddRefs).length === 0 &&
          !!g12.json.data.signalDismissed && Object.keys(g12.json.data.signalDismissed).length === 0,
          JSON.stringify(g12.json.data.mddRefs) + ' / ' + JSON.stringify(g12.json.data.signalDismissed));
  }

  /* ---------- 2g. v2.17：指数日 K 解析（纯函数重放，不依赖外网） ---------- */
  console.log('\n【2g】指数日 K 解析与路由校验');
  {
    const serverSrc = fs.readFileSync(path.join(WS, 'server.js'), 'utf8');
    function grab(name) {
      const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{');
      const mm = re.exec(serverSrc);
      if (!mm) return '';
      let depth = 1, i = mm.index + mm[0].length;
      const start = i;
      while (i < serverSrc.length && depth > 0) {
        if (serverSrc[i] === '{') depth++;
        else if (serverSrc[i] === '}') depth--;
        i++;
      }
      return serverSrc.slice(mm.index, i);
    }
    const box = new Function(
      grab('f10DateToTs') + '\n' + grab('parseIndexKline') + '\n' + grab('parseSinaKline') +
      '\nreturn { f10DateToTs: f10DateToTs, parseIndexKline: parseIndexKline, parseSinaKline: parseSinaKline };')();
    const raw = JSON.stringify({ data: { name: '沪深300', klines: ['2024-01-02,3431.11', '2024-01-03,3400.5'] } });
    const parsed = box.parseIndexKline(raw, '000300');
    check('指数 K 线解析出 { code, name, points:[{ts,nav}] }',
          !!parsed && parsed.code === '000300' && parsed.name === '沪深300' &&
          parsed.points.length === 2 && parsed.points[1].nav === 3400.5,
          JSON.stringify(parsed));
    check('指数 K 线日期 → 北京时间零点时间戳（与净值点同口径）',
          parsed.points[0].ts === Date.UTC(2024, 0, 2) - 8 * 3600 * 1000,
          String(parsed && parsed.points[0].ts));
    check('非法 / 空数据返回 null（不抛错）',
          box.parseIndexKline('not json', '000300') === null &&
          box.parseIndexKline(JSON.stringify({ data: { klines: [] } }), '000300') === null);
    // 备用源：新浪日 K 解析
    const sinaRaw = JSON.stringify([
      { day: '2024-01-02', open: '1', high: '1', low: '1', close: '3431.110', volume: '1' },
      { day: '2024-01-03', close: '3400.500' },
      { day: 'bad-day', close: '1' }
    ]);
    const sp = box.parseSinaKline(sinaRaw, '000300');
    check('新浪日 K 解析：close → nav、day → 时间戳，坏行丢弃、name 留空由前端兜底',
          !!sp && sp.code === '000300' && sp.name === '' && sp.points.length === 2 &&
          sp.points[0].nav === 3431.11 && sp.points[1].nav === 3400.5 &&
          sp.points[0].ts === Date.UTC(2024, 0, 2) - 8 * 3600 * 1000,
          JSON.stringify(sp));
    check('新浪日 K：非数组 / 空数组返回 null（不抛错）',
          box.parseSinaKline('{}', '000300') === null &&
          box.parseSinaKline('[]', '000300') === null &&
          box.parseSinaKline('not json', '000300') === null);
    check('服务端 secid 规则：399xxx / 899xxx → 深市 0.，其余 → 沪市 1.',
          /const sz = \/\^\(399\|899\)\/\.test\(code\);/.test(serverSrc) &&
          /\(sz \? '0\.' : '1\.'\) \+ code/.test(serverSrc));
    check('主源为东财 push2his；失败自动退回新浪（sz/sh 前缀 + datalen=8000）',
          serverSrc.indexOf('https://push2his.eastmoney.com/api/qt/stock/kline/get') >= 0 &&
          serverSrc.indexOf('https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData') >= 0 &&
          /\(sz \? 'sz' : 'sh'\) \+ code \+ '&scale=240&ma=no&datalen=8000'/.test(serverSrc));
    check('上游白名单精确放行新浪两个指数主机（money.finance / stock.finance）',
          /ALLOWED_UPSTREAM_EXACT_HOSTS = \['money\.finance\.sina\.com\.cn', 'stock\.finance\.sina\.com\.cn'\]/.test(serverSrc) &&
          /ALLOWED_UPSTREAM_EXACT_HOSTS\.indexOf\(hostname\) >= 0/.test(serverSrc));
    const badIdx = await req('GET', '/api/index/kline?code=abc');
    check('/api/index/kline 代码校验 → 400', badIdx.status === 400, 'status=' + badIdx.status);
    const badIdx2 = await req('GET', '/api/index/kline?code=XYZ');
    check('/api/index/kline 未登记代码 XYZ → 400（只放行 6 位 A 股代码与 NDX / INX）',
          badIdx2.status === 400, 'status=' + badIdx2.status);

    // v2.17.2：海外指数（新浪美股日 K）
    const box2 = new Function(grab('f10DateToTs') + '\n' + grab('parseSinaUsDaily') +
      '\nreturn { parseSinaUsDaily: parseSinaUsDaily };')();
    const jsonp = '/*<script>location.href=\'//sina.com\';</script>*/ var _x=(' + JSON.stringify([
      { d: '2014-02-18', o: '3668.99', h: '3685.18', l: '3658.64', c: '3679.43', v: '1' },
      { d: '2014-02-19', o: '1', h: '1', l: '1', c: '3680.5', v: '1' },
      { d: 'bad', c: '1' }
    ]) + ');';
    const usp = box2.parseSinaUsDaily(jsonp, 'NDX');
    check('新浪美股指数日 K（JSONP）解析：d → 日期、c → 收盘，坏行丢弃',
          !!usp && usp.code === 'NDX' && usp.name === '' && usp.points.length === 2 &&
          usp.points[0].nav === 3679.43 && usp.points[1].nav === 3680.5 &&
          usp.points[0].ts === Date.UTC(2014, 1, 18) - 8 * 3600 * 1000, JSON.stringify(usp));
    check('新浪美股日 K：非 JSONP / 空数组返回 null（不抛错）',
          box2.parseSinaUsDaily('not jsonp', 'NDX') === null &&
          box2.parseSinaUsDaily('var _x=([]);', 'NDX') === null &&
          box2.parseSinaUsDaily(null, 'NDX') === null);
    check('服务端指数来源表：NDX → .NDX、INX → .INX；海外指数只走新浪美股日 K',
          /const INDEX_KLINE_SOURCES = \{/.test(serverSrc) &&
          /NDX: \{ sinaUs: '\.NDX' \}/.test(serverSrc) && /INX: \{ sinaUs: '\.INX' \}/.test(serverSrc) &&
          serverSrc.indexOf('US_MinKService.getDailyK?symbol=') >= 0);
    check('路由校验同时放行海外指数代码（!INDEX_KLINE_SOURCES[code] → 400）',
          /!\/\^\\d\{6\}\$\/\.test\(code\) && !INDEX_KLINE_SOURCES\[code\]/.test(serverSrc));

    // v2.17.2：数据新鲜度守卫（停更源丢弃，避免把 2019 年停更数据当「成立以来」）
    const box3 = new Function('var INDEX_STALE_MS = 30 * 24 * 3600 * 1000;\n' + grab('indexPointsFresh') +
      '\nreturn { indexPointsFresh: indexPointsFresh };')();
    const nowT = 1790000000000;
    check('indexPointsFresh：最新点在 30 天内 → 有效；超过 30 天 / 空 → 失效',
          box3.indexPointsFresh([{ ts: nowT - 5 * 86400000, nav: 1 }], nowT) === true &&
          box3.indexPointsFresh([{ ts: nowT - 29 * 86400000, nav: 1 }], nowT) === true &&
          box3.indexPointsFresh([{ ts: nowT - 31 * 86400000, nav: 1 }], nowT) === false &&
          box3.indexPointsFresh([], nowT) === false &&
          box3.indexPointsFresh(null, nowT) === false);
    check('两个源的结果都经 indexPointsFresh 校验（停更源不会返回给前端）',
          /if \(parsed && indexPointsFresh\(parsed\.points\)\) return parsed;/.test(serverSrc) &&
          /if \(!indexPointsFresh\(parsed\.points\)\) throw new Error\('美股指数日 K 数据过旧/.test(serverSrc));
  }

  console.log('\n【2b】写入前快照');
  const backupDir = path.join(TMP, 'backups');
  const snaps = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((f) => f.indexOf('records-') === 0) : [];
  check('生成记录快照', snaps.length >= 1, 'backups=' + snaps.join(','));
  if (snaps.length) {
    const snap = JSON.parse(fs.readFileSync(path.join(backupDir, snaps[0]), 'utf8'));
    check('快照内容为可解析的记录数据', Array.isArray(snap.records));
  }

  /* ---------- 3. 损坏文件隔离 ---------- */
  console.log('\n【3】损坏文件隔离保留');
  fs.writeFileSync(recFile, '{"records": [ 这不是合法 JSON', 'utf8');
  const bad2 = await req('GET', '/api/store');
  check('损坏 → 返回 corrupt 标记（而不是静默重置）',
        bad2.status === 200 && bad2.json && bad2.json.corrupt === true,
        bad2.body.slice(0, 120));
  const quarantined = fs.readdirSync(TMP).filter((f) => f.indexOf('records.json.corrupt-') === 0);
  check('损坏文件被改名保留（未丢失）', quarantined.length === 1, fs.readdirSync(TMP).join(','));
  if (quarantined.length) {
    const kept = fs.readFileSync(path.join(TMP, quarantined[0]), 'utf8');
    check('保留的是原始损坏内容（未覆盖）', kept.indexOf('这不是合法 JSON') > 0);
  }
  const corruptedData = bad2.json && bad2.json.data;
  check('损坏时返回空记录骨架，供前端降级', !!(corruptedData && Array.isArray(corruptedData.records)));

  /* ---------- 4. 净值缓存 ---------- */
  console.log('\n【4】净值缓存（单只增删）');
  const fund = {
    code: '000001',
    name: '测试基金',
    points: [{ ts: ts('2026-02-01'), nav: 2.0, daily: 0, ac: 2.5 }],
    full: true, inceptionTs: ts('2026-02-01'), updatedAt: ts('2026-02-01'),
  };
  const putNav = await req('POST', '/api/nav?code=000001', fund);
  check('POST /api/nav?code= 写入单只成功', putNav.status === 200 && putNav.json.ok === true,
        putNav.body.slice(0, 120));
  const getNav = await req('GET', '/api/nav');
  check('GET /api/nav 含新写入的基金', !!(getNav.json && getNav.json.data.funds['000001']));
  check('净值点保留 ac（累计净值）字段',
        getNav.json.data.funds['000001'].points[0].ac === 2.5);
  const delNav = await req('DELETE', '/api/nav?code=000001');
  check('DELETE /api/nav?code= 删除单只成功', delNav.status === 200 && delNav.json.removed === true);
  const getNav2 = await req('GET', '/api/nav');
  check('删除后不再返回该基金', !getNav2.json.data.funds['000001']);
  const putBad = await req('POST', '/api/nav?code=abc', fund);
  check('非法代码 → 400', putBad.status === 400, 'status=' + putBad.status);

  /* ---------- 5. 访问控制 ---------- */
  console.log('\n【5】访问控制（Host / Origin / CORS）');
  const evilHost = await req('GET', '/api/store', null, { Host: 'evil.example.com' });
  check('非本机 Host → 403（防 DNS rebinding）', evilHost.status === 403, 'status=' + evilHost.status);
  const evilOrigin = await req('GET', '/api/store', null, { Origin: 'http://evil.example.com' });
  check('非本机 Origin → 403（防跨站读写持仓）', evilOrigin.status === 403, 'status=' + evilOrigin.status);
  const sameOrigin = await req('GET', '/api/ping', null, { Origin: 'http://127.0.0.1:' + PORT });
  check('本机同源 Origin → 200', sameOrigin.status === 200, 'status=' + sameOrigin.status);
  check('响应不再携带通配 CORS 头',
        !sameOrigin.headers['access-control-allow-origin'],
        String(sameOrigin.headers['access-control-allow-origin']));
  check('另起端口不算同源',
        (await req('GET', '/api/ping', null, { Origin: 'http://127.0.0.1:9999' })).status === 403);

  /* ---------- 6. 静态资源与参数校验 ---------- */
  console.log('\n【6】静态资源与参数校验');
  const idx = await req('GET', '/');
  check('首页可访问', idx.status === 200 && idx.body.indexOf('<html') >= 0);
  const trav1 = await req('GET', '/../server.js');
  check('路径穿越 /../server.js 未泄露源码',
        trav1.status !== 200 && trav1.body.indexOf('FUND_WORKBENCH_PORT') < 0,
        'status=' + trav1.status);
  const trav2 = await req('GET', '/..%2f..%2fserver.js');
  check('编码穿越 /..%2f 未泄露源码',
        trav2.status !== 200 && trav2.body.indexOf('FUND_WORKBENCH_PORT') < 0,
        'status=' + trav2.status);
  const badCode = await req('GET', '/api/fund/nav?code=abc');
  check('/api/fund/nav 代码校验 → 400', badCode.status === 400, 'status=' + badCode.status);
  const noKey = await req('GET', '/api/fund/search');
  check('/api/fund/search 缺参数 → 400', noKey.status === 400, 'status=' + noKey.status);

  /* ---------- 7. 关闭 ---------- */
  child.kill();
  await wait(300);
  check('迁移日志已打印', out.indexOf('已拆分迁移旧数据') >= 0, out.slice(0, 160));

  console.log('\n' + '='.repeat(58));
  console.log('  服务端契约测试：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  console.log('='.repeat(58) + '\n');

  rmrf(TMP);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本异常:', e);
  try { rmrf(TMP); } catch (err) {}
  process.exit(1);
});
