/**
 * 基金买入工作台 - 本地服务
 *
 * 职责：
 *   1. 托管 public/ 下的静态页面
 *   2. 代理天天基金（东方财富）公开接口，绕过浏览器 CORS 限制
 *   3. 本地持久化：用户记录与净值缓存**分开存储**
 *
 * 存储设计（v2）：
 *   data/records.json    用户记录（不可再生）—— 双写 localStorage、带 rev 并发校验、写入前快照
 *   data/navCache.json   净值缓存（可再生）—— 仅本地文件，单只基金增量写入
 *   data/backups/        记录快照（自动轮转，保留最近 N 份）
 *   data/store.json      旧版单文件（首次启动自动拆分迁移，原文件改名保留）
 *
 * 安全：仅监听回环地址；校验 Host / Origin，拒绝非本机页面的跨源读写。
 *
 * 启动：node server.js  （Windows 下可双击 启动.cmd）
 * 访问：http://127.0.0.1:8765
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { spawn } = require('child_process');

const PORT = Number(process.env.FUND_WORKBENCH_PORT) || 8765;
const HOST = '127.0.0.1';
const APP_URL = 'http://' + HOST + ':' + PORT;
// 由 启动.cmd 置为 1：服务就绪后自动用默认浏览器打开页面（手动 node server.js 不弹）
const AUTO_OPEN = process.env.FUND_WORKBENCH_OPEN === '1';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// 数据目录可通过环境变量重定向（供自动化测试使用隔离目录，避免碰真实数据）
const DATA_DIR = process.env.FUND_WORKBENCH_DATA_DIR
  ? path.resolve(process.env.FUND_WORKBENCH_DATA_DIR)
  : path.join(ROOT, 'data');
const RECORDS_FILE = path.join(DATA_DIR, 'records.json');
const NAV_FILE = path.join(DATA_DIR, 'navCache.json');
const LEGACY_FILE = path.join(DATA_DIR, 'store.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

const STORE_VERSION = 2;
const MAX_BACKUPS = 8;                          // 快照最多保留份数
const SNAPSHOT_MIN_INTERVAL = 5 * 60 * 1000;   // 两次快照的最小间隔（避免每次保存都占空间）
const ALLOWED_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/* ------------------------------------------------------------------ */
/* 通用文件工具                                                        */
/* ------------------------------------------------------------------ */

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

function stamp() {
  const d = new Date();
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
         p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

/**
 * 隔离异常文件：改名保留，绝不删除 —— 损坏 ≠ 空，原文件可能是唯一副本。
 * 返回改名后的文件名（失败返回 null）。
 */
function quarantine(file, label) {
  try {
    const target = file + '.' + (label || 'corrupt') + '-' + stamp() + '.bak';
    fs.renameSync(file, target);
    console.error('[store] 已隔离并保留可疑文件 →', path.basename(target));
    return path.basename(target);
  } catch (e) {
    console.error('[store] 隔离失败：', e.message);
    return null;
  }
}

/**
 * 读取 JSON 文件
 * 返回 { missing, corrupt, data, backup }
 * corrupt 时文件已被改名保留，data 为 null
 */
function readJsonFile(file, label) {
  if (!fs.existsSync(file)) return { missing: true, corrupt: false, data: null, backup: null };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error('[store] 读取失败：', e.message);
    return { missing: false, corrupt: true, data: null, backup: null };
  }
  if (!raw.trim()) {
    // 空文件：保留副本后按"无数据"处理
    return { missing: false, corrupt: false, data: null, backup: quarantine(file, 'empty') };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('顶层不是对象');
    return { missing: false, corrupt: false, data: parsed, backup: null };
  } catch (e) {
    console.error('[store] ' + path.basename(file) + ' 解析失败：' + e.message);
    return { missing: false, corrupt: true, data: null, backup: quarantine(file, label || 'corrupt') };
  }
}

/** 原子写入：先写临时文件再改名 */
function writeJsonAtomic(file, obj) {
  ensureDirs();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 写入前快照：按时间节流 + 只保留最近 N 份 */
function snapshot(file, prefix) {
  try {
    if (!fs.existsSync(file)) return;
    ensureDirs();
    const list = () => fs.readdirSync(BACKUP_DIR)
      .filter((f) => f.indexOf(prefix + '-') === 0 && f.slice(-5) === '.json')
      .sort();

    const files = list();
    if (files.length) {
      const newest = path.join(BACKUP_DIR, files[files.length - 1]);
      if (Date.now() - fs.statSync(newest).mtimeMs < SNAPSHOT_MIN_INTERVAL) return;
    }
    fs.copyFileSync(file, path.join(BACKUP_DIR, prefix + '-' + stamp() + '.json'));
    const after = list();
    while (after.length > MAX_BACKUPS) {
      fs.unlinkSync(path.join(BACKUP_DIR, after.shift()));
    }
  } catch (e) {
    console.error('[store] 快照失败（不影响本次保存）：', e.message);
  }
}

/* ------------------------------------------------------------------ */
/* 用户记录（records.json）                                            */
/* ------------------------------------------------------------------ */

function emptyRecords() {
  return {
    version: STORE_VERSION,
    rev: 0,
    records: [],
    currentCode: '',
    fundOrder: [],
    fundPinned: {},
    fundSort: { key: '', dir: 'desc' },
    categories: [],
    fundCat: {},
    catCollapsed: {},
    dismissedTodos: {},
    mddRefs: {},
    signalDismissed: {},
    savedAt: null,
  };
}

// 自定义类别上限（与前端 CFG.CAT_MAX / CFG.CAT_NAME_MAX 保持一致）
const CAT_MAX = 30;
const CAT_NAME_MAX = 12;

// 基金代码格式：6 位数字
const FUND_CODE_RE = /^\d{6}$/;

/**
 * currentCode 归一：必须是 6 位基金代码或空串
 */
function normalizeCurrentCode(v) {
  const s = String(v == null ? '' : v).slice(0, 20);
  return FUND_CODE_RE.test(s) ? s : '';
}

/**
 * fundOrder 归一：元素必须是 6 位基金代码字符串、去重、限量 500
 */
function normalizeFundOrder(arr) {
  const out = [];
  if (!Array.isArray(arr)) return out;
  const seen = Object.create(null);
  for (let i = 0; i < arr.length && out.length < 500; i++) {
    const code = String(arr[i] == null ? '' : arr[i]).slice(0, 20);
    if (!FUND_CODE_RE.test(code) || seen[code]) continue;
    seen[code] = true;
    out.push(code);
  }
  return out;
}

/**
 * fundPinned 归一：键必须是 6 位基金代码、值必须严格为 true；危险键丢弃
 * 防止 __proto__ / constructor 等键污染原型链，也防止任意字符串键撑大文件
 */
function normalizeFundPinned(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (!FUND_CODE_RE.test(k)) continue;
    if (obj[k] !== true) continue;
    out[k] = true;
  }
  return out;
}

/**
 * fundSort 归一：只保留白名单 key 与 desc/asc 方向
 */
function normalizeFundSort(obj) {
  const out = { key: '', dir: 'desc' };
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  const k = String(obj.key == null ? '' : obj.key);
  if (k === 'vsBuy' || k === 'vsSell' || k === 'mdd') out.key = k;
  const d = String(obj.dir == null ? '' : obj.dir);
  if (d === 'desc' || d === 'asc') out.dir = d;
  return out;
}

/**
 * 自定义类别归一：只保留 { id, name }
 * id 去重、name 去首尾空白且不得为空并截断、总量不超过 CAT_MAX
 */
function normalizeCategories(arr) {
  const out = [];
  if (!Array.isArray(arr)) return out;
  // 无原型表：id 来自客户端 / 导入文件，避免 __proto__ / toString 之类的键污染去重表
  const seen = Object.create(null);
  for (const it of arr) {
    if (out.length >= CAT_MAX) break;
    if (!it || typeof it !== 'object') continue;
    const id = String(it.id == null ? '' : it.id).trim().slice(0, 40);
    const name = String(it.name == null ? '' : it.name).trim().slice(0, CAT_NAME_MAX);
    if (!id || !name || seen[id]) continue;
    seen[id] = true;
    out.push({ id, name });
  }
  return out;
}

/**
 * 分组收起状态归一：{ 类别 id: true } = 已收起，缺省 / 非 true = 展开（与前端同名函数规则一致）
 * 只保留「分组仍然存在」的键（未分类组的键是空串 ''，单独放行）
 */
function normalizeCatCollapsed(obj, validIds) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const key of Object.keys(obj)) {
    const id = String(key == null ? '' : key).slice(0, 40);
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    if (id !== '' && (!validIds || !validIds[id])) continue;
    if (obj[key] !== true) continue;
    out[id] = true;
  }
  return out;
}

/** 基金 → 类别映射归一：只保留「目标类别仍然存在」的项，多余字段一律丢弃 */
function normalizeFundCat(obj, validIds) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const key of Object.keys(obj)) {
    const code = String(key == null ? '' : key).slice(0, 20);
    const v = obj[key];
    if (!code || v === null || v === undefined) continue;
    // 原型链上的名字不能当普通键存：赋值会改原型而不是加字段，映射会静默丢失
    if (code === '__proto__' || code === 'constructor' || code === 'prototype') continue;
    const catId = String(v).slice(0, 40);
    if (!catId) continue;
    if (validIds && !validIds[catId]) continue;
    out[code] = catId;
  }
  return out;
}

/** 待办提醒的消除记录：{ 待办标识: 情境指纹 }，只接受字符串键值，限量防膨胀 */
function normalizeDismissedTodos(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  const keys = Object.keys(obj).slice(0, 200);
  for (const k of keys) {
    if (!k || k.length > 80) continue;
    const v = obj[k];
    if (v === null || v === undefined) continue;
    out[k] = String(v).slice(0, 80);
  }
  return out;
}

/**
 * 「最大回撤」参照归一（v2.17 / v2.17.2）：
 *   'self' 显式选「自身」（覆盖自动匹配）/ 6 位基金代码 / 'idx:代码'
 *   （代码 = 6 位 A 股指数或 INDEX 表里的海外指数如 NDX / INX）；其余回退 'self'
 *   （旧版下拉里的 'current' 已下线，按非法值回退为 'self'）
 */
function normalizeMddRef(v) {
  const s = String(v == null ? '' : v).slice(0, 20);
  if (s === 'self') return s;
  if (FUND_CODE_RE.test(s)) return s;
  const ix = /^idx:([A-Za-z0-9]{1,12})$/.exec(s);
  if (ix && (/^\d{6}$/.test(ix[1]) || INDEX_KLINE_SOURCES[ix[1]])) return s;
  return 'self';
}

/**
 * 每个基金各自的最大回撤参照表：{ 基金代码: 参照 }；键必须是 6 位基金代码。
 * 显式 'self' 也保留（表示「不自动匹配、就用自身」）。
 */
function normalizeMddRefs(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  const keys = Object.keys(obj).slice(0, 500);
  for (const k of keys) {
    if (!FUND_CODE_RE.test(k)) continue;
    out[k] = normalizeMddRef(obj[k]);
  }
  return out;
}

/** 「建议买卖」忽略记录归一：与待办忽略同规则（字符串键值、限量） */
function normalizeSignalDismissed(obj) {
  return normalizeDismissedTodos(obj);
}

/** 规范化为前端可用的记录结构（容错，不抛错） */
function normalizeRecords(obj) {
  const out = emptyRecords();
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj.records)) out.records = obj.records;
  out.currentCode = normalizeCurrentCode(obj.currentCode);
  out.fundOrder = normalizeFundOrder(obj.fundOrder);
  out.fundPinned = normalizeFundPinned(obj.fundPinned);
  out.fundSort = normalizeFundSort(obj.fundSort);
  // 自定义类别：类别表归一后再据此校验映射，避免留下指向已删类别的悬空映射
  out.categories = normalizeCategories(obj.categories);
  const catIds = Object.create(null);
  for (const c of out.categories) catIds[c.id] = true;
  out.fundCat = normalizeFundCat(obj.fundCat, catIds);
  out.catCollapsed = normalizeCatCollapsed(obj.catCollapsed, catIds);
  out.dismissedTodos = normalizeDismissedTodos(obj.dismissedTodos);
  out.mddRefs = normalizeMddRefs(obj.mddRefs);
  out.signalDismissed = normalizeSignalDismissed(obj.signalDismissed);
  out.rev = typeof obj.rev === 'number' ? obj.rev : 0;
  out.savedAt = obj.savedAt || null;
  return out;
}

/**
 * 旧版单文件 data/store.json → records.json + navCache.json
 * 原文件改名为 store.json.migrated-*.bak（保留，不删）
 */
function migrateLegacyIfNeeded() {
  if (fs.existsSync(RECORDS_FILE) || fs.existsSync(NAV_FILE)) return false;
  if (!fs.existsSync(LEGACY_FILE)) return false;

  const r = readJsonFile(LEGACY_FILE, 'corrupt');
  if (r.corrupt || !r.data) return false;

  const legacy = r.data;
  try {
    ensureDirs();
    const rec = normalizeRecords({
      records: legacy.records,
      currentCode: legacy.currentCode,
      fundOrder: legacy.fundOrder,
      fundPinned: legacy.fundPinned,
      fundSort: legacy.fundSort,
      savedAt: legacy.savedAt,
    });
    rec.rev = 1;
    writeJsonAtomic(RECORDS_FILE, rec);

    const nav = { version: STORE_VERSION, funds: normalizeFunds(legacy.funds || {}) };
    writeJsonAtomic(NAV_FILE, nav);

    fs.renameSync(LEGACY_FILE, LEGACY_FILE + '.migrated-' + stamp() + '.bak');
    console.log('[store] 已拆分迁移旧数据：记录 ' + rec.records.length + ' 条 / 基金 ' +
                Object.keys(nav.funds).length + ' 只（原 store.json 已改名保留）');
    return true;
  } catch (e) {
    console.error('[store] 迁移失败：', e.message);
    return false;
  }
}

function loadRecords() {
  migrateLegacyIfNeeded();
  const r = readJsonFile(RECORDS_FILE, 'corrupt');
  if (r.corrupt) return { corrupt: true, backup: r.backup, data: emptyRecords() };
  return { corrupt: false, backup: null, data: normalizeRecords(r.data) };
}

/**
 * 保存记录：带 rev 并发校验，且单进程内串行化执行
 *   - 客户端 rev 与服务端不一致 → conflict（绝不静默覆盖，交由用户决定）
 *   - 通过 → 先快照再写入，rev + 1
 *   - 串行化：用 promise 链排队，确保 load → check rev → write 这一串操作
 *     不会被并发请求交错（避免 TOCTOU 导致后写覆盖先写）
 */
let _saveChain = Promise.resolve();
function saveRecords(obj) {
  const run = function () {
    const cur = loadRecords();
    const currentRev = cur.data.rev || 0;
    if (typeof obj.rev === 'number' && obj.rev !== currentRev) {
      return { conflict: true, rev: currentRev, data: cur.data };
    }
    const next = normalizeRecords(obj);
    next.version = STORE_VERSION;
    next.rev = currentRev + 1;
    next.savedAt = Date.now();

    snapshot(RECORDS_FILE, 'records');
    writeJsonAtomic(RECORDS_FILE, next);
    return { conflict: false, rev: next.rev };
  };
  // 无论前一个任务成功或失败都继续，链不断；返回的 promise 由路由 await
  const p = _saveChain.then(run, run);
  _saveChain = p.catch(function () { /* 链不断，错误由路由侧处理 */ });
  return p;
}

/* ------------------------------------------------------------------ */
/* 净值缓存（navCache.json，可再生）                                   */
/* ------------------------------------------------------------------ */

/** 把旧的 acPoints（累计净值序列）按时间戳合并进每个净值点 */
function normalizePoints(points, acPoints) {
  if (!Array.isArray(points)) return [];
  const hasAc = points.length && points[0] && points[0].ac !== undefined;
  let acMap = null;
  if (!hasAc) {
    acMap = new Map();
    if (Array.isArray(acPoints)) {
      for (let i = 0; i < acPoints.length; i++) {
        const p = acPoints[i];
        if (p && typeof p.ts === 'number') acMap.set(p.ts, p.nav);
      }
    }
  }
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || typeof p.ts !== 'number' || typeof p.nav !== 'number' || !(p.nav > 0)) continue;
    let ac = null;
    if (hasAc) ac = typeof p.ac === 'number' ? p.ac : null;
    else if (acMap && acMap.has(p.ts)) ac = acMap.get(p.ts);
    out.push({
      ts: p.ts,
      nav: p.nav,
      daily: typeof p.daily === 'number' ? p.daily : null,
      ac: ac,
    });
  }
  return out;
}

function normalizeFund(raw) {
  if (!raw || typeof raw !== 'object' || !raw.code) return null;
  const points = normalizePoints(raw.points, raw.acPoints);
  if (!points.length) return null;
  return {
    code: raw.code,
    name: raw.name || raw.code,
    points: points,
    full: raw.full === true,
    inceptionTs: typeof raw.inceptionTs === 'number' ? raw.inceptionTs : points[0].ts,
    updatedAt: raw.updatedAt || null,
    fetchedAt: raw.fetchedAt || 0,
  };
}

function normalizeFunds(funds) {
  const out = {};
  if (!funds || typeof funds !== 'object') return out;
  const keys = Object.keys(funds);
  for (let i = 0; i < keys.length; i++) {
    const f = normalizeFund(funds[keys[i]]);
    if (f) out[keys[i]] = f;
  }
  return out;
}

function loadNav() {
  const r = readJsonFile(NAV_FILE, 'navcorrupt');
  const funds = r.data ? normalizeFunds(r.data.funds) : {};
  return { corrupt: r.corrupt, backup: r.backup, funds: funds };
}

function writeNav(funds) {
  writeJsonAtomic(NAV_FILE, { version: STORE_VERSION, funds: funds, savedAt: Date.now() });
}

/* ------------------------------------------------------------------ */
/* 上游请求                                                            */
/* ------------------------------------------------------------------ */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/**
 * 上游请求协议 / 主机白名单：
 *   只允许 http(s) 协议、只允许下列主机：
 *     - *.eastmoney.com（天天基金 / 东财行情）
 *     - money.finance.sina.com.cn（新浪财经：指数日 K 备用源，v2.17.1）
 *   防止上游被劫持/中间人篡改时诱导本服务访问内网地址（SSRF）。
 */
const ALLOWED_UPSTREAM_PROTOCOLS = ['http:', 'https:'];
const ALLOWED_UPSTREAM_EXACT_HOSTS = ['money.finance.sina.com.cn', 'stock.finance.sina.com.cn'];
function isAllowedUpstream(hostname) {
  if (!hostname) return false;
  if (ALLOWED_UPSTREAM_EXACT_HOSTS.indexOf(hostname) >= 0) return true;
  return hostname === 'eastmoney.com' || hostname.endsWith('.eastmoney.com');
}

/**
 * 用 node 原生 https 拉取上游文本，自动跟随 302/301 跳转
 * 协议与主机白名单在入口与每次重定向前都校验一次
 */
function fetchText(targetUrl, referer, redirectDepth) {
  redirectDepth = redirectDepth || 0;
  return new Promise(function (resolve, reject) {
    if (redirectDepth > 5) return reject(new Error('重定向次数过多'));

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (e) {
      return reject(new Error('目标地址非法'));
    }

    if (ALLOWED_UPSTREAM_PROTOCOLS.indexOf(parsed.protocol) < 0) {
      return reject(new Error('不允许的上游协议：' + parsed.protocol));
    }
    if (!isAllowedUpstream(parsed.hostname)) {
      return reject(new Error('不允许的上游主机：' + parsed.hostname));
    }

    const opts = {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: referer || 'https://fund.eastmoney.com/',
      },
      timeout: 15000,
    };

    const req = https.request(parsed, opts, function (res) {
      const code = res.statusCode || 0;

      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        let nextParsed;
        try {
          nextParsed = new URL(res.headers.location, parsed);
        } catch (e) {
          return reject(new Error('重定向目标非法'));
        }
        if (ALLOWED_UPSTREAM_PROTOCOLS.indexOf(nextParsed.protocol) < 0) {
          return reject(new Error('不允许的重定向协议：' + nextParsed.protocol));
        }
        if (!isAllowedUpstream(nextParsed.hostname)) {
          return reject(new Error('不允许的重定向主机：' + nextParsed.hostname));
        }
        return resolve(fetchText(nextParsed.toString(), referer, redirectDepth + 1));
      }

      if (code !== 200) {
        res.resume();
        return reject(new Error('上游返回 HTTP ' + code));
      }

      const chunks = [];
      res.on('data', function (c) {
        chunks.push(c);
      });
      res.on('end', function () {
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });

    req.on('timeout', function () {
      req.destroy(new Error('上游请求超时'));
    });
    req.on('error', function (e) {
      reject(e);
    });
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/* 上游数据解析                                                        */
/* ------------------------------------------------------------------ */

/**
 * 拉取基金完整信息（名称 / 单位净值 / 累计净值）
 * 上游文件形如 JS 变量赋值：
 *   var fS_name = "...";
 *   var Data_netWorthTrend = [{x:时间戳, y:单位净值, equityReturn:日涨跌%}];
 *   var Data_ACWorthTrend = [[时间戳, 累计净值]];
 *
 * 累计净值 − 单位净值 = 累计每份分红（复权修正量），用于避免分红除权日
 * 被误判为"下跌/抄底"，也用于持有收益的口径修正。
 */
async function getFundDetail(code) {
  const target = 'https://fund.eastmoney.com/pingzhongdata/' + code + '.js';
  const raw = await fetchText(target, 'https://fund.eastmoney.com/' + code + '.html');

  // 基金名称
  let name = '';
  const nameMatch = raw.match(/var\s+fS_name\s*=\s*"([^"]*)"/);
  if (nameMatch) name = nameMatch[1];

  // 单位净值序列
  let trend = [];
  const trendMatch = raw.match(/var\s+Data_netWorthTrend\s*=\s*(\[[\s\S]*?\]);/);
  if (trendMatch) {
    try {
      trend = JSON.parse(trendMatch[1])
        .map(function (item) {
          return {
            ts: item.x,
            nav: item.y,
            daily: typeof item.equityReturn === 'number' ? item.equityReturn : null,
          };
        })
        .filter(function (item) {
          return typeof item.ts === 'number' && typeof item.nav === 'number' && item.nav > 0;
        });
    } catch (e) {
      trend = [];
    }
  }

  // 累计净值：按时间戳对齐到每个净值点（不做位置切片，避免序列错位）
  let acMap = new Map();
  const acMatch = raw.match(/var\s+Data_ACWorthTrend\s*=\s*(\[[\s\S]*?\]);/);
  if (acMatch) {
    try {
      const arr = JSON.parse(acMatch[1]);
      for (let i = 0; i < arr.length; i++) {
        const p = arr[i];
        if (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number') {
          acMap.set(p[0], p[1]);
        }
      }
    } catch (e) {
      acMap = new Map();
    }
  }
  // f10 兜底补齐：pingzhongdata 偶发停更（如 007721 卡在旧日期）时，
  // 官方 f10 历史净值接口通常仍是新的。失败则忽略，不影响主数据。
  try {
    const lastTs = trend.length ? trend[trend.length - 1].ts : null;
    const extra = await fetchRecentFromF10(code, lastTs);
    if (extra.length) trend = mergePoints(trend, extra);
  } catch (e) {
    console.error('[nav] f10 补齐失败（忽略，不影响 pingzhongdata 数据）：', e.message);
  }

  let divDays = 0;
  for (let i = 0; i < trend.length; i++) {
    trend[i].ac = acMap.has(trend[i].ts) ? acMap.get(trend[i].ts) : null;
    if (trend[i].ac != null && trend[i].ac - trend[i].nav > 1e-9) divDays++;
  }

  if (!name || trend.length === 0) {
    throw new Error('未查到该基金代码的净值数据，请确认代码是否正确');
  }

  return {
    code: code,
    name: name,
    points: trend,
    inceptionTs: trend[0].ts,
    full: true,
    updatedAt: trend[trend.length - 1].ts,
    // 含分红的交易日数量，便于核对复权口径是否生效
    divDays: divDays,
  };
}

/**
 * f10 历史净值接口的日期字符串（YYYY-MM-DD）→ 时间戳。
 * 与 pingzhongdata 口径对齐：ts 取北京时间当日零点（UTC 零点 − 8h）。
 */
function f10DateToTs(fsrq) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(fsrq == null ? '' : fsrq));
  if (!m) return null;
  const ts = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return isNaN(ts) ? null : ts - 8 * 3600 * 1000;
}

/**
 * 解析 f10 lsjz 接口响应 → 净值点数组（容错，不抛错）
 * 行结构：{ FSRQ:'2026-09-28', DWJZ:'2.2477', LJJZ:'2.2477', JZZZL:'-0.29' }
 */
function parseF10Lsjz(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return [];
  }
  const list = (data && data.Data && data.Data.LSJZList) || [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const ts = f10DateToTs(r && r.FSRQ);
    const nav = parseFloat(r && r.DWJZ);
    if (ts === null || !isFinite(nav) || nav <= 0) continue;
    const ac = parseFloat(r && r.LJJZ);
    const daily = parseFloat(r && r.JZZZL);
    out.push({
      ts: ts,
      nav: nav,
      daily: isFinite(daily) ? daily : null,
      ac: isFinite(ac) ? ac : null,
    });
  }
  return out;
}

/**
 * 合并净值点：按 ts 去重（a 侧优先，即 pingzhongdata 数据优先），输出按时间升序
 */
function mergePoints(a, b) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < a.length; i++) {
    const p = a[i];
    if (!p || typeof p.ts !== 'number' || seen.has(p.ts)) continue;
    seen.add(p.ts);
    out.push(p);
  }
  for (let i = 0; i < b.length; i++) {
    const p = b[i];
    if (!p || typeof p.ts !== 'number' || seen.has(p.ts)) continue;
    seen.add(p.ts);
    out.push(p);
  }
  out.sort(function (x, y) { return x.ts - y.ts; });
  return out;
}

/**
 * pingzhongdata 停更兜底：从 f10 历史净值接口翻页拉取最近净值，
 * 直到最旧一条已接上现有序列（existingLastTs）或翻完上限。
 * 只补缺口，不重建全量历史（全量仍以 pingzhongdata 为主）。
 */
async function fetchRecentFromF10(code, existingLastTs) {
  const PAGE_SIZE = 49;
  const MAX_PAGES = 8; // 49 × 8 ≈ 392 个交易日，足够覆盖长期停更
  const collected = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const target =
      'https://api.fund.eastmoney.com/f10/lsjz?fundCode=' + code +
      '&pageIndex=' + page + '&pageSize=' + PAGE_SIZE;
    const raw = await fetchText(target, 'https://fund.eastmoney.com/' + code + '.html');
    const rows = parseF10Lsjz(raw);
    if (!rows.length) break;
    collected.push.apply(collected, rows);
    let oldest = Infinity;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].ts < oldest) oldest = rows[i].ts;
    }
    if (existingLastTs == null || oldest <= existingLastTs) break; // 已与旧序列接上
    if (rows.length < PAGE_SIZE) break; // 到底了
  }
  return collected;
}

/**
 * 指数日 K 线解析（东财 push2his）：行结构 "YYYY-MM-DD,收盘价"
 * 返回 { code, name, points: [{ ts, nav }] }（容错，不抛错；失败返回 null 由调用方报错）
 */
function parseIndexKline(raw, code) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  const d = data && data.data;
  if (!d || !Array.isArray(d.klines) || !d.klines.length) return null;
  const points = [];
  for (let i = 0; i < d.klines.length; i++) {
    const parts = String(d.klines[i]).split(',');
    if (parts.length < 2) continue;
    const ts = f10DateToTs(parts[0]);
    const nav = parseFloat(parts[1]);
    if (ts === null || !isFinite(nav) || !(nav > 0)) continue;
    points.push({ ts: ts, nav: nav });
  }
  if (!points.length) return null;
  points.sort(function (a, b) { return a.ts - b.ts; });
  return { code: code, name: d.name || code, points: points };
}

/**
 * 新浪指数日 K 解析：[{ day:'YYYY-MM-DD', close:'3995.203', ... }] → { code, name, points }
 * 新浪不返回指数名称（name 留空，前端用内置常用名兜底）
 */
function parseSinaKline(raw, code) {
  let arr;
  try {
    arr = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  if (!Array.isArray(arr) || !arr.length) return null;
  const points = [];
  for (let i = 0; i < arr.length; i++) {
    const r = arr[i];
    const ts = f10DateToTs(r && r.day);
    const nav = parseFloat(r && r.close);
    if (ts === null || !isFinite(nav) || !(nav > 0)) continue;
    points.push({ ts: ts, nav: nav });
  }
  if (!points.length) return null;
  points.sort(function (a, b) { return a.ts - b.ts; });
  return { code: code, name: '', points: points };
}

/**
 * 指数日 K 来源表（v2.17.2）：
 *   - 6 位数字代码 = A 股指数：主源东财 push2his（secid：399xxx / 899xxx → 深市 0.，其余 → 沪市 1.）
 *     → 失败退回新浪财经 A 股日 K（sh / sz 前缀、datalen=8000）
 *   - 下表里的非数字代码 = 海外指数（新浪美股日 K，symbol 以 . 开头，不复权、原币种）
 *     NDX 纳斯达克100（新浪数据自 2014-02-18 起）；INX 标普500（自 2004-01-02 起）
 */
const INDEX_KLINE_SOURCES = {
  NDX: { sinaUs: '.NDX' },
  INX: { sinaUs: '.INX' }
};

/** 指数日 K 最新点超过 30 天未更新视为失效（例如新浪 sh000922 停在 2019-01，不能当「成立以来」用） */
const INDEX_STALE_MS = 30 * 24 * 3600 * 1000;
function indexPointsFresh(points, now) {
  if (!points || !points.length) return false;
  const last = points[points.length - 1].ts;
  const t = now == null ? Date.now() : now;
  return (t - last) <= INDEX_STALE_MS;
}

/**
 * 指数日 K 拉取：
 *   海外指数（INDEX_KLINE_SOURCES）→ 新浪美股日 K；
 *   A 股指数 → 东财 push2his 主源，失败自动退回新浪 A 股日 K；两个源都失败才抛错。
 * 每个源的结果都要过「数据新鲜度」检查（indexPointsFresh），停更源直接丢弃换下一个。
 */
async function getIndexKline(code) {
  const us = INDEX_KLINE_SOURCES[code];
  if (us) {
    const target =
      'https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_x=/US_MinKService.getDailyK?symbol=' +
      encodeURIComponent(us.sinaUs);
    const raw = await fetchText(target, 'https://finance.sina.com.cn/');
    const parsed = parseSinaUsDaily(raw, code);
    if (!parsed) throw new Error('美股指数日 K 解析失败（新浪返回为空或格式变化）');
    if (!indexPointsFresh(parsed.points)) throw new Error('美股指数日 K 数据过旧（最新点 ' + new Date(parsed.points[parsed.points.length - 1].ts).toISOString().slice(0, 10) + '）');
    return parsed;
  }
  const sz = /^(399|899)/.test(code);
  let firstErr = null;
  try {
    const target =
      'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + (sz ? '0.' : '1.') + code +
      '&ut=fa5fd1943c7b386f172d6893dbfba10b&fields1=f1,f2,f3&fields2=f51,f53&klt=101&fqt=0&beg=0&end=20500101';
    const raw = await fetchText(target, 'https://quote.eastmoney.com/');
    const parsed = parseIndexKline(raw, code);
    if (parsed && indexPointsFresh(parsed.points)) return parsed;
    firstErr = new Error(parsed ? '东财数据过旧' : '东财返回空数据');
  } catch (e) {
    firstErr = e;
  }
  try {
    const target =
      'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=' +
      (sz ? 'sz' : 'sh') + code + '&scale=240&ma=no&datalen=8000';
    const raw = await fetchText(target, 'https://finance.sina.com.cn/');
    const parsed = parseSinaKline(raw, code);
    if (parsed && indexPointsFresh(parsed.points)) return parsed;
  } catch (e2) { /* 两家都失败 → 下方统一报错 */ }
  throw new Error('指数数据加载失败（东财 / 新浪两个数据源均未取到：' +
                  (firstErr ? firstErr.message : '无返回') + '）');
}

/**
 * 新浪美股指数日 K 解析：JSONP 包装 /*<script>…*\/ var _x=([{d:'2014-02-18', o, h, l, c, v}, …]);
 * d = 日期，c = 收盘；返回 { code, name:'', points:[{ts,nav}] }，非法返回 null
 */
function parseSinaUsDaily(raw, code) {
  if (typeof raw !== 'string') return null;
  const a = raw.indexOf('([');
  const b = raw.lastIndexOf('])');
  if (a < 0 || b < 0 || b <= a + 2) return null;
  let arr;
  try {
    arr = JSON.parse(raw.slice(a + 1, b + 1));
  } catch (e) {
    return null;
  }
  if (!Array.isArray(arr) || !arr.length) return null;
  const points = [];
  for (let i = 0; i < arr.length; i++) {
    const r = arr[i];
    const ts = f10DateToTs(r && r.d);
    const nav = parseFloat(r && r.c);
    if (ts === null || !isFinite(nav) || !(nav > 0)) continue;
    points.push({ ts: ts, nav: nav });
  }
  if (!points.length) return null;
  points.sort(function (x, y) { return x.ts - y.ts; });
  return { code: code, name: '', points: points };
}

/**
 * 模糊搜索基金（输入代码或名称片段）
 */
async function searchFund(keyword) {
  const target =
    'https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx?m=1&key=' +
    encodeURIComponent(keyword);
  const raw = await fetchText(target, 'https://fund.eastmoney.com/');
  const jsonText = raw.replace(/^[^(]*\(/, '').replace(/\);\s*$/, '');
  const data = JSON.parse(jsonText);

  const list = (data && data.Datas) || [];
  return list
    .filter(function (item) {
      return item.CATEGORYDESC === '基金' || /^\d{6}$/.test(item.CODE || '');
    })
    .slice(0, 12)
    .map(function (item) {
      return {
        code: item.CODE,
        name: item.NAME,
      };
    })
    .filter(function (item) {
      return /^\d{6}$/.test(item.code || '');
    });
}

/* ------------------------------------------------------------------ */
/* HTTP 工具                                                           */
/* ------------------------------------------------------------------ */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > 32 * 1024 * 1024) {
        reject(new Error('请求体过大（单次不超过 32MB）'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function serveStatic(res, pathname) {
  let rel = pathname;
  try {
    rel = decodeURIComponent(pathname);
  } catch (e) {
    rel = pathname;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  rel = rel.replace(/\\/g, '/');

  // 防目录穿越：归一化后把最终路径钉死在 PUBLIC_DIR 内
  const safe = path.normalize(rel).replace(/^([.][.][/\\])+/, '');
  const filePath = path.resolve(PUBLIC_DIR, '.' + (safe.charAt(0) === '/' ? safe : '/' + safe));

  if (filePath !== PUBLIC_DIR && filePath.indexOf(PUBLIC_DIR + path.sep) !== 0) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }

  fs.readFile(filePath, function (err, buf) {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

/* ------------------------------------------------------------------ */
/* 访问控制：只接受本机页面                                            */
/* ------------------------------------------------------------------ */

function hostNameOf(hostHeader) {
  if (!hostHeader) return '';
  const h = String(hostHeader).trim();
  if (h.charAt(0) === '[') {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : h;
  }
  const i = h.indexOf(':');
  return i >= 0 ? h.slice(0, i) : h;
}

/**
 * 双保险：
 *   1) Host 头必须是本机回环地址 —— 防 DNS rebinding（攻击者域名解析到 127.0.0.1 时 Host 仍是其域名）
 *   2) 若带 Origin，其主机名与端口必须与本服务一致（同源 POST 也会带 Origin）
 * 返回 null 表示通过，否则返回拒绝原因
 */
function checkAccess(req) {
  const hn = hostNameOf(req.headers.host);
  if (ALLOWED_HOSTS.indexOf(hn) < 0) return '非法的 Host：' + (req.headers.host || '(空)');

  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    let o;
    try {
      o = new URL(origin);
    } catch (e) {
      return '非法的 Origin';
    }
    if (ALLOWED_HOSTS.indexOf(o.hostname) < 0) return '不允许的跨源来源：' + origin;
    const oPort = o.port || (o.protocol === 'https:' ? '443' : '80');
    if (String(oPort) !== String(PORT)) return '不允许的跨源端口：' + origin;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

const server = http.createServer(async function (req, res) {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname || '/';
  const method = req.method || 'GET';

  // 不下发任何跨源共享（CORS）响应头：页面与接口同源，本就不需要；
  // 一旦放开通配，任意网站都能读写你本机的持仓数据。
  const deny = checkAccess(req);
  if (deny) {
    return sendJson(res, 403, { ok: false, error: deny });
  }
  if (method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    /* ---------- 用户记录 ---------- */
    if (pathname === '/api/store' && method === 'GET') {
      const r = loadRecords();
      if (r.corrupt) {
        return sendJson(res, 200, {
          ok: false,
          corrupt: true,
          backup: r.backup,
          rev: 0,
          data: r.data,
          error: '数据文件损坏，已隔离保留为 ' + (r.backup || '(隔离文件)') + '，未做任何覆盖',
        });
      }
      return sendJson(res, 200, { ok: true, rev: r.data.rev || 0, data: r.data });
    }

    if (pathname === '/api/store' && method === 'POST') {
      const body = await readBody(req);
      let obj;
      try {
        obj = JSON.parse(body);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: '数据格式错误' });
      }
      if (!obj || typeof obj !== 'object' || !Array.isArray(obj.records)) {
        return sendJson(res, 400, { ok: false, error: '数据结构不合法：records 必须是数组' });
      }

      let out;
      try {
        out = await saveRecords(obj);
      } catch (e) {
        console.error('[store] 写入失败：', e.message);
        return sendJson(res, 500, { ok: false, error: '写入本地文件失败：' + e.message });
      }
      if (out.conflict) {
        return sendJson(res, 409, {
          ok: false,
          conflict: true,
          rev: out.rev,
          data: out.data,
          error: '数据已被其他页面修改',
        });
      }
      return sendJson(res, 200, { ok: true, rev: out.rev });
    }

    /* ---------- 净值缓存 ---------- */
    if (pathname === '/api/nav' && method === 'GET') {
      const r = loadNav();
      if (r.corrupt) {
        return sendJson(res, 200, {
          ok: false,
          corrupt: true,
          backup: r.backup,
          data: { version: STORE_VERSION, funds: r.funds },
          error: '净值缓存损坏，已隔离保留为 ' + (r.backup || '(隔离文件)') + '（可由上游重新拉取）',
        });
      }
      return sendJson(res, 200, { ok: true, data: { version: STORE_VERSION, funds: r.funds } });
    }

    if (pathname === '/api/nav' && method === 'POST') {
      const body = await readBody(req);
      let obj;
      try {
        obj = JSON.parse(body);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: '数据格式错误' });
      }
      const current = loadNav().funds;
      const code = (parsed.query.code || '').trim();

      if (code) {
        if (!/^\d{6}$/.test(code)) {
          return sendJson(res, 400, { ok: false, error: '基金代码必须是 6 位数字' });
        }
        const fund = normalizeFund(obj);
        if (!fund) return sendJson(res, 400, { ok: false, error: '净值数据不合法或为空' });
        current[code] = fund;
      } else {
        // 整体替换（导入备份时使用）
        if (!obj || typeof obj !== 'object' || !obj.funds) {
          return sendJson(res, 400, { ok: false, error: '缺少 funds 字段' });
        }
        const replaced = normalizeFunds(obj.funds);
        for (const k in current) delete current[k];
        for (const k2 in replaced) current[k2] = replaced[k2];
      }

      try {
        writeNav(current);
      } catch (e) {
        console.error('[nav] 写入失败：', e.message);
        return sendJson(res, 500, { ok: false, error: '写入净值缓存失败：' + e.message });
      }
      return sendJson(res, 200, { ok: true, count: Object.keys(current).length });
    }

    if (pathname === '/api/nav' && method === 'DELETE') {
      const code = (parsed.query.code || '').trim();
      const current = loadNav().funds;
      if (code) {
        if (!current[code]) return sendJson(res, 200, { ok: true, removed: false });
        delete current[code];
      } else {
        for (const k in current) delete current[k];
      }
      try {
        writeNav(current);
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: '写入净值缓存失败：' + e.message });
      }
      return sendJson(res, 200, { ok: true, removed: true, count: Object.keys(current).length });
    }

    /* ---------- 基金搜索 ---------- */
    if (pathname === '/api/fund/search') {
      const key = (parsed.query.key || '').trim();
      if (!key) return sendJson(res, 400, { ok: false, error: '请输入基金代码或名称' });
      if (key.length > 32) return sendJson(res, 400, { ok: false, error: '搜索关键词过长（不超过 32 字符）' });
      const list = await searchFund(key);
      return sendJson(res, 200, { ok: true, data: list });
    }

    /* ---------- 基金净值详情 ---------- */
    if (pathname === '/api/fund/nav') {
      const code = (parsed.query.code || '').trim();
      if (!/^\d{6}$/.test(code)) {
        return sendJson(res, 400, { ok: false, error: '基金代码必须是 6 位数字' });
      }
      const detail = await getFundDetail(code);
      return sendJson(res, 200, { ok: true, data: detail });
    }

    /* ---------- 指数日 K（「最大回撤」参照用，v2.17） ---------- */
    if (pathname === '/api/index/kline' && method === 'GET') {
      const code = (parsed.query.code || '').trim();
      // 6 位 A 股指数代码，或海外指数表内的代码（NDX / INX …）
      if (!/^\d{6}$/.test(code) && !INDEX_KLINE_SOURCES[code]) {
        return sendJson(res, 400, { ok: false, error: '指数代码应为 6 位数字（A 股指数）或 NDX / INX（海外指数）' });
      }
      const data = await getIndexKline(code);
      return sendJson(res, 200, { ok: true, data: data });
    }

    /* ---------- 健康检查 ---------- */
    if (pathname === '/api/ping') {
      return sendJson(res, 200, { ok: true, service: 'fund-workbench', version: STORE_VERSION });
    }

    /* ---------- 静态资源 ---------- */
    return serveStatic(res, pathname);
  } catch (e) {
    console.error('[error]', pathname, e.message);
    return sendJson(res, 500, { ok: false, error: e.message || '服务内部错误' });
  }
});

/**
 * 自动打开浏览器的命令规格（纯函数，便于静态重放测试）：
 *   win32 → cmd /c start "" <url>；darwin → open；其他 → xdg-open
 */
function browserOpenSpec(targetUrl, platform) {
  if (platform === 'win32') return { cmd: 'cmd', args: ['/c', 'start', '', String(targetUrl)] };
  if (platform === 'darwin') return { cmd: 'open', args: [String(targetUrl)] };
  return { cmd: 'xdg-open', args: [String(targetUrl)] };
}

/** 用系统默认浏览器打开地址（独立进程，不阻塞/不随服务退出）；仅 AUTO_OPEN 时调用 */
function openBrowser(targetUrl) {
  var spec = browserOpenSpec(targetUrl, process.platform);
  if (!spec) return false;
  try {
    var child = spawn(spec.cmd, spec.args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', function (e) { console.error('自动打开浏览器失败：', e.message); });
    child.unref();
    return true;
  } catch (e) {
    console.error('自动打开浏览器失败：', e.message);
    return false;
  }
}

/** 探测端口上运行的是否就是本服务（用于「已在运行」时直接弹页面而不是报错退出） */
function isOwnServerRunning(cb) {
  var done = false;
  function finish(v) { if (done) return; done = true; cb(v); }
  var req = http.get({ host: HOST, port: PORT, path: '/api/ping', timeout: 1200 }, function (res) {
    var raw = '';
    res.on('data', function (chunk) { raw += chunk; });
    res.on('end', function () {
      try {
        var j = JSON.parse(raw);
        finish(!!(j && j.ok && j.service === 'fund-workbench'));
      } catch (e) { finish(false); }
    });
  });
  req.on('timeout', function () { req.destroy(); finish(false); });
  req.on('error', function () { finish(false); });
}

server.listen(PORT, HOST, function () {
  const line = '='.repeat(52);
  // 启动即完成旧数据迁移，避免"首次访问才发现数据在旧文件里"
  try {
    migrateLegacyIfNeeded();
  } catch (e) {
    console.error('[store] 启动迁移检查失败：', e.message);
  }
  console.log('\n' + line);
  console.log('  基金买入工作台 已启动');
  console.log(line);
  console.log('  访问地址：' + APP_URL);
  console.log('  记录文件：' + RECORDS_FILE);
  console.log('  净值缓存：' + NAV_FILE);
  console.log('  自动快照：' + BACKUP_DIR);
  console.log('  按 Ctrl + C 可停止服务');
  if (AUTO_OPEN) console.log('  已自动打开浏览器；若未弹出请手动访问上面的地址');
  console.log(line + '\n');
  if (AUTO_OPEN) openBrowser(APP_URL);
});

server.on('error', function (e) {
  if (e.code === 'EADDRINUSE') {
    console.log('\n' + '='.repeat(52));
    console.log('  端口 ' + PORT + ' 已被占用 —— 很可能服务已经在运行了。');
    console.log('');
    console.log('  直接用浏览器打开这个地址即可使用：');
    console.log('  ' + APP_URL);
    console.log('');
    console.log('  如果确认没有在运行，请关闭占用该端口的程序后重试，');
    console.log('  或修改 server.js 顶部的 PORT 换一个端口。');
    console.log('='.repeat(52) + '\n');
    if (AUTO_OPEN) {
      // 启动脚本重复双击：确认是本服务在跑 → 直接弹出页面并以 0 退出，控制台自动关闭
      isOwnServerRunning(function (own) {
        if (own) openBrowser(APP_URL);
        process.exit(own ? 0 : 1);
      });
      return;
    }
    process.exit(1);
  } else {
    console.error('[启动失败]', e.message);
    process.exit(1);
  }
});
