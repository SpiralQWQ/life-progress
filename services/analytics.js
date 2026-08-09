// analytics.js — Dashboard aggregation
const path = require('path');
const fsp = require('fs').promises;
const C = require('../config');
const { MS_PER_DAY, isDataArtifactName, RECOVERABLE_NAME_RE, zeroPad2, _sanitizeError, DEFAULT_BATCH_CONCURRENCY, mapLimit, rangeDayKeys } = require('./helpers');
const { dateKey: toKey, blockHour, blockToMs } = require('./date-utils-shared');
const { loadSummaries, loadDiary, listCompressedArchives, findCompressedArchive } = require('./summary');
const { listManualNotes } = require('./manual');
const { readImportedEntries } = require('./importer');
const PRIV = require('./privacy'); // P2 隐私打码：时间线/今日回顾渲染前对手动补记/导入/日记摘要打码，与导出/云端打码口径一致

// Constants moved to config.js — accessed via C.HEATMAP_DAYS etc.

async function getDashboardData(dayKey, period = 'day') {
  try {
    // path-escape 防护：dayKey 必须是 yyyy-MM-dd，非法（含 ../、盘符等）直接返回空仪表盘，
    // 防止拼入 loadSummaries→path.join(C.SUMM_DIR, dayKey+'.json') 越目录读取任意 .json。
    if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
      return { totalBlocks: 0, totalHours: 0, catDist: [], swRank: [], projRank: [], hourly: [], dates: [], period, error: 'invalid_dayKey' };
    }
    const days = period === 'day' ? [dayKey] : period === 'week' ? weekRange(dayKey) : monthRange(dayKey);
    const allSummaries = (await mapLimit(days, DEFAULT_BATCH_CONCURRENCY, d => loadSummaries(d))).flat();
    if (!allSummaries.length) return { totalBlocks: 0, totalHours: 0, catDist: [], swRank: [], projRank: [], hourly: [], dates: days };
    // 与 aggregateDay/longestFocusStreak 同源归一：应用 customize 层（项目别名/分类覆盖/每日标签），
    // 保证仪表盘(日/周/月)与周报/统计面板/目标追踪显示一致的项目名与分类名。
    const norm = await _applyCustomize(allSummaries);
    const catDist = categoryDistribution(norm);
    return {
      totalBlocks: norm.length,
      totalHours: Math.round(norm.length * C.BLOCK_MINUTES / 60 * 10) / 10,
      catDist,
      swRank: softwareRank(norm),
      projRank: projectRank(norm),
      hourly: hourlyDistribution(norm),
      dates: days,
      period,
    };
  } catch (err) {
    console.error('[analytics] getDashboardData error:', err);
    return { totalBlocks: 0, totalHours: 0, catDist: [], swRank: [], projRank: [], hourly: [], dates: [], period, error: err.message };
  }
}

function weekRange(dayKey) { const d = new Date(dayKey + 'T00:00:00'); if (isNaN(d.getTime())) return []; d.setDate(d.getDate() - 6); const days = []; for (let i = 0; i < C.WEEK_DAYS; i++) { const t = new Date(d); t.setDate(t.getDate() + i); days.push(toKey(t)); } return days; }
function monthRange(dayKey) { const d = new Date(dayKey + 'T00:00:00'); if (isNaN(d.getTime())) return []; const days = []; for (let i = 0; i < C.MONTH_DAYS; i++) { const t = new Date(d); t.setDate(t.getDate() + i - C.MONTH_DAYS + 1); days.push(toKey(t)); } return days; }

function categoryDistribution(summaries) {
  const map = {}; summaries.forEach(s => { const c = s.category || '未知'; map[c] = (map[c] || 0) + 1; });
  const total = summaries.length;
  return Object.entries(map).map(([name, count]) => ({ name, count, pct: Math.round(count / total * 100) })).sort((a, b) => b.count - a.count);
}

function softwareRank(summaries) {
  const map = {};
  summaries.forEach(s => (s.software || []).forEach(sw => { map[sw] = (map[sw] || 0) + 1; }));
  return Object.entries(map).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, C.TOP_N);
}

function projectRank(summaries) {
  const map = {};
  summaries.forEach(s => { if (s.project) map[s.project] = (map[s.project] || 0) + 1; });
  return Object.entries(map).map(([name, count]) => ({ name, minutes: count * C.BLOCK_MINUTES })).sort((a, b) => b.minutes - a.minutes).slice(0, C.TOP_N);
}

function hourlyDistribution(summaries) {
  const map = {};
  summaries.forEach(s => { const h = blockHour(s.block); if (h != null) { map[h] = (map[h] || 0) + 1; } });
  return Object.entries(map).map(([hour, count]) => ({ hour, count })).sort((a, b) => a.hour.localeCompare(b.hour));
}

async function getHeatmapData() {
  try {
    const dayKeys = Array.from({ length: C.HEATMAP_DAYS }, (_, i) => {
      const d = new Date(Date.now() - i * MS_PER_DAY);
      return toKey(d);
    });
    // 有界并发逐日聚合：HEATMAP_DAYS 逐日读盘由 helpers.mapLimit 限制为 O(8) 并行，
    // 避免 Promise.all 一次性扇出 N 路 loadSummaries 读盘（文件描述符/内存随天数线性耗尽）。
    const results = await mapLimit(dayKeys, DEFAULT_BATCH_CONCURRENCY, async dk => {
      let s = await loadSummaries(dk);
      // 与 aggregateDay/longestFocusStreak 同源归一：应用 customize 层（项目别名/分类覆盖/每日标签），
      // 保证热力图的分类名与周报/统计面板显示一致。
      s = await _applyCustomize(s);
      return { dk, s };
    });
    return results.map(({ dk, s }) => {
      const catMap = {};
      s.forEach(x => { const c = x.category || '未知'; catMap[c] = (catMap[c] || 0) + 1; });
      return { date: dk, blocks: s.length, categories: catMap };
    });
  } catch (err) {
    console.error('[analytics] getHeatmapData error:', err);
    return { error: err.message };
  }
}

async function getHourlyToday() {
  try {
    const raw = await loadSummaries(toKey(new Date()));
    // 与 aggregateDay/longestFocusStreak 同源归一：应用 customize 层，保证今日小时分布与统计面板一致。
    const s = await _applyCustomize(raw);
    return Object.fromEntries(hourlyDistribution(s).map(h => [h.hour, h.count]));
  } catch (err) {
    console.error('[analytics] getHourlyToday error:', err);
    return {};
  }
}

// ── Storage statistics (storage-stats view) ────────────────────────────────
// Single source of truth backing the get-storage-stats IPC: walks C.ROOT
// counting PNG screenshots + data.json payloads and stats C.SUMM_DIR /
// C.DIARY_DIR, returning global totals plus a per-date (yyyy-MM-dd) breakdown.
// main.js delegates to this so export/backup/view share one tree enumeration
// instead of each re-walking C.ROOT with divergent rules.
async function computeStorageStats() {
  const result = {
    screenshots: { count: 0, size: 0 },
    dataJson: { count: 0, size: 0 },
    recoverable: { count: 0, size: 0 },
    compressed: { count: 0, size: 0 },
    summaries: { count: 0, size: 0 },
    diaries: { count: 0, size: 0 },
    logDetails: { count: 0, size: 0 },
    manualNotes: { count: 0, size: 0 },
    userCustom: { count: 0, size: 0 },
    imported: { count: 0, size: 0 },
    // exportFootprint: exports/ mirrors LIVE data (each export package duplicates the
    // day's screenshots/summaries/diaries/log-details), so summing it with the live
    // buckets would double-charge disk usage. It is reported as a SEPARATE 'export
    // footprint' line item — consumers must NOT include it in the live-data grand total.
    exportFootprint: { count: 0, size: 0 },
    audit: { count: 0, size: 0 },
    perDate: {},
  };
  const touch = (date, bucket, count, size) => {
    if (!date) return;
    let entry = result.perDate[date];
    if (!entry) entry = result.perDate[date] = { screenshots: { count: 0, size: 0 }, dataJson: { count: 0, size: 0 }, recoverable: { count: 0, size: 0 }, archives: { count: 0, size: 0 }, summaries: { exists: false, count: 0, size: 0 }, diaries: { exists: false, count: 0, size: 0 }, logDetails: { count: 0, size: 0 }, manualNotes: { count: 0, size: 0 }, userCustom: { count: 0, size: 0 }, imported: { count: 0, size: 0 }, exportFootprint: { count: 0, size: 0 } };
    entry[bucket].count += count;
    entry[bucket].size += size;
    if (bucket === 'summaries' || bucket === 'diaries') entry[bucket].exists = true;
  };
  try {
    const monDirs = await fsp.readdir(C.ROOT);
    for (const mon of monDirs.sort()) {
      if (!/^\d{4}-\d{2}$/.test(mon)) continue;
      const monPath = path.join(C.ROOT, mon);
      let hrEntries;
      try { hrEntries = await fsp.readdir(monPath); } catch { continue; }
      for (const hr of hrEntries.sort()) {
        if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hr)) continue;
        const hrPath = path.join(monPath, hr);
        const date = hr.substring(0, 10);
        let files;
        try { files = await fsp.readdir(hrPath); } catch { continue; }
        for (const f of files) {
          const fp = path.join(hrPath, f);
          let st;
          try { st = await fsp.stat(fp); } catch { continue; }
          if (f.endsWith('.png')) { result.screenshots.count++; result.screenshots.size += st.size; touch(date, 'screenshots', 1, st.size); }
          else if (f === 'data.json') { result.dataJson.count++; result.dataJson.size += st.size; touch(date, 'dataJson', 1, st.size); }
          else if (isDataArtifactName(f)) { if (RECOVERABLE_NAME_RE.test(f)) { result.recoverable.count++; result.recoverable.size += st.size; touch(date, 'recoverable', 1, st.size); } }
        }
      }
    }
  } catch (e) { console.error('[analytics.computeStorageStats] walk error:', e); }
  const statJsonDir = async (dir, bucket) => {
    try {
      const files = await fsp.readdir(dir);
      for (const f of files.sort()) {
        if (!f.endsWith('.json')) continue;
        const fp = path.join(dir, f);
        let st;
        try { st = await fsp.stat(fp); } catch { continue; }
        result[bucket].count++;
        result[bucket].size += st.size;
        const date = f.slice(0, -5);
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) touch(date, bucket, 1, st.size);
      }
    } catch (e) { /* dir may not exist yet */ }
  };
  // Sibling data dirs share LOG_DETAIL_DIR's dataRoot parent. log-details / manual-notes /
  // user-custom keep flat yyyy-MM-dd.json files, but exports nests per-day subfolders
  // (exports/<dayKey>/*), so recurse and inherit the date from date-named subfolders.
  // exports/ packages DUPLICATE live data (screenshots/summaries/diaries/log-details), so
  // they are tallied into the separate `exportFootprint` bucket — never the live-data
  // totals, and per-date entries go to their own exportFootprint sub-bucket.
  const statRecDir = async (dir, bucket, datePrefix = '') => {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fp = path.join(dir, ent.name);
      let st;
      try { st = await fsp.stat(fp); } catch { continue; }
      if (ent.isDirectory()) {
        const d = /^\d{4}-\d{2}-\d{2}$/.test(ent.name) ? ent.name : datePrefix;
        await statRecDir(fp, bucket, d);
        continue;
      }
      result[bucket].count++;
      result[bucket].size += st.size;
      const date = datePrefix || ent.name.slice(0, -5);
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) touch(date, bucket, 1, st.size);
    }
  };
  await Promise.all([
    statJsonDir(C.SUMM_DIR, 'summaries'),
    statJsonDir(C.DIARY_DIR, 'diaries'),
    statJsonDir(C.LOG_DETAIL_DIR, 'logDetails'),
    statJsonDir(path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes'), 'manualNotes'),
    statRecDir(path.join(C.LOG_DETAIL_DIR, '..', 'user-custom'), 'userCustom'),
    statJsonDir(path.join(C.LOG_DETAIL_DIR, '..', 'imported'), 'imported'),
    statRecDir(path.join(C.LOG_DETAIL_DIR, '..', 'exports'), 'exportFootprint'),
  ]);
  // 统计持久化审计文件 <dataRoot>/audit-config.jsonl — C.ROOT 的父目录即当前数据根目录
  try {
    const auditPath = path.join(path.dirname(C.ROOT), C.AUDIT_LOG_FILE);
    const st = await fsp.stat(auditPath);
    result.audit.count = 1;
    result.audit.size = st.size;
  } catch (e) { /* 审计文件尚不存在 */ }
  // Compressed-archive bucket: compress-date-data + delete-date-screenshots pack a
  // day's raw hour dirs into a date-derived .zip then delete them, so a compressed-only
  // date survives ONLY inside the archive. listCompressedArchives/findCompressedArchive
  // are the same enumerators that drive view/export/backup, so the storage view now
  // reports those dates (via an `archives` perDate sub-bucket) instead of 0 screenshots
  // and an empty perDate entry. Each unique archive counts once in result.compressed;
  // every derived yyyy-MM-dd date gets its own perDate.archives entry.
  try {
    const archiveDates = await listCompressedArchives();
    // Distinguish day-level (yyyy-MM-dd.zip) vs month-level (yyyy-MM.zip) archives.
    // listCompressedArchives expands a month-level zip into every day of the month
    // and findCompressedArchive returns that same month zip for each covered day, so
    // charging the full size per date inflated perDate sizes by ~daysInMonth. Instead
    // group each date under its unique archive and: day-level keeps full size on its
    // single date, month-level spreads size/dayCount across the covered days. Both
    // the perDate sum and result.compressed then match (each unique file counted once).
    const statByPath = new Map();      // ap -> stat (dedup + result.compressed)
    const datesByArchive = new Map();  // ap -> [dayKeys covered by this archive]
    for (const dk of archiveDates) {
      let ap = null;
      try { ap = await findCompressedArchive(dk); } catch { ap = null; }
      if (!ap) continue;
      let st = statByPath.get(ap);
      if (!st) {
        try { st = await fsp.stat(ap); statByPath.set(ap, st); } catch (e) { console.warn('[analytics.computeStorageStats] archive stat failed:', ap, e); continue; }
      }
      let dates = datesByArchive.get(ap);
      if (!dates) { dates = []; datesByArchive.set(ap, dates); }
      dates.push(dk);
    }
    for (const [ap, dates] of datesByArchive) {
      const st = statByPath.get(ap);
      if (st && /^\d{4}-\d{2}-\d{2}(?:_screenshots)?\.zip$/i.test(path.basename(ap))) {
        // day-level archive: full size on its single date
        touch(dates[0], 'archives', 1, st.size);
      } else if (st && dates.length > 0) {
        // month-level archive: each covered date counts as one archive covering it,
        // size spread across covered dates with Math.floor + first-day remainder so
        // every perDate.archives.size stays integral and their sum equals st.size.
        const n = dates.length;
        const perDay = Math.floor(st.size / n);
        const remainder = st.size % n;
        for (let i = 0; i < n; i++) {
          touch(dates[i], 'archives', 1, perDay + (i === 0 ? remainder : 0));
        }
      }
    }
    for (const st of statByPath.values()) {
      result.compressed.count++;
      result.compressed.size += st.size;
    }
  } catch (e) { console.error('[analytics.computeStorageStats] archive scan error:', e); }
  return result;
}

// ── 统计聚合引擎（周报/月报/统计面板/目标追踪数据源）────────────────────────
// aggregateDay 优先读取 log-details/<dayKey>.json（main.js organizeDay 产物：
// sections[].totalMinutes 求和 + bullets 逐条，project/category 按 dominantProject）；
// 文件缺失/损坏时回退到 summaries/<dayKey>.json 逐块聚合（每块时长默认 BLOCK_MINUTES）。
// 全部容错：无数据/异常一律返回空结构与 0，绝不对调用方 throw。

const _BLOCK_MINUTES_MS = C.BLOCK_MINUTES * 60000;   // 10 分钟块的毫秒数
const _FOCUS_GAP_MIN = C.SECTION_GAP_IDLE_MINUTES;    // 连续焦点断流阈值（分钟），引用 config.js 单一真源

// customize.js 由并行 Agent 创建（契约：applyToSummaries(summaries)→副本，
// project 已被别名归一、分类已覆盖）。尚未就绪时降级为本地最小归一
// （trim + 默认值），保证本模块可独立运行、绝不因缺依赖而 throw。
function _loadCustomize() {
  try { return require('./customize'); }
  catch (e) { return null; }
}

async function _applyCustomize(summs) {
  var list = Array.isArray(summs) ? summs : [];
  try {
    var c = _loadCustomize();
    if (c && typeof c.applyToSummaries === 'function') {
      var out = await c.applyToSummaries(list);
      if (Array.isArray(out)) return out;
    }
  } catch (e) { /* 降级本地归一 */ }
  return list.slice().map(function (s) {
    if (!s || typeof s !== 'object') return s;
    var proj = String(s.project || '').trim();
    var cat = String(s.category || '').trim();
    return {
      block: s.block, timeRange: s.timeRange,
      project: proj || '未知',
      category: cat || '未知',
      description: s.description,
      software: Array.isArray(s.software) ? s.software : [],
      recordCount: s.recordCount, summarizedAt: s.summarizedAt
    };
  });
}

// block key "yyyy-MM-dd_HH-mm" → epoch ms（解析失败返回 NaN）
// 委托 date-utils-shared.blockToMs —— 单一解析源头，消除跨文件重复正则。
function _blockStartMs(block) {
  return blockToMs(block);
}

// 单块时长：若 summary 自带 minutes 字段（未来扩展）则用之，否则默认 BLOCK_MINUTES。
function _blockMinutes(b) {
  if (b && typeof b.minutes === 'number' && b.minutes > 0) return b.minutes;
  return C.BLOCK_MINUTES;
}

function _fmtHm(ms) {
  if (typeof ms !== 'number' || isNaN(ms)) return '';
  var d = new Date(ms);
  return zeroPad2(d.getHours()) + ':' + zeroPad2(d.getMinutes());
}

// "HH:MM" → 当天分钟数（跨天无关，仅用于同日连续性判定）
function _hmMinOfDay(hm) {
  if (typeof hm !== 'string') return NaN;
  var m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) return NaN;
  var h = parseInt(m[1], 10), mm = parseInt(m[2], 10);
  if (h < 0 || h > 23 || mm < 0 || mm > 59) return NaN;
  return h * 60 + mm;
}

// 按块时间排序的 summary 数组 → 最长连续同一 project 段。
// 连续定义：project 不变 且 相邻块无 >10min+120s 的缺口（缺块=注意力中断）。
function _longestFocusFromBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return null;
  var sorted = blocks.slice().sort(function (a, b) {
    var ta = _blockStartMs(a && a.block), tb = _blockStartMs(b && b.block);
    if (isNaN(ta)) return isNaN(tb) ? 0 : 1;
    if (isNaN(tb)) return -1;
    return ta - tb;
  });
  var best = null, cur = null;
  for (var i = 0; i < sorted.length; i++) {
    var b = sorted[i] || {};
    var proj = String(b.project || '未知');
    var startMs = _blockStartMs(b.block);
    var mins = _blockMinutes(b);
    var contiguous = false;
    if (cur && proj === cur.project && !isNaN(startMs) && !isNaN(cur.endMs)) {
      contiguous = (startMs - cur.endMs) <= (_BLOCK_MINUTES_MS + 120000);
    }
    if (!cur || proj !== cur.project || !contiguous) {
      if (cur && (best === null || cur.minutes > best.minutes)) best = cur;
      cur = { project: proj, minutes: 0, startMs: startMs, endMs: (isNaN(startMs) ? NaN : startMs + _BLOCK_MINUTES_MS) };
    } else {
      cur.endMs = startMs + _BLOCK_MINUTES_MS;
    }
    cur.minutes += mins;
  }
  if (cur && (best === null || cur.minutes > best.minutes)) best = cur;
  if (!best) return null;
  return { project: best.project, minutes: best.minutes, start: _fmtHm(best.startMs), end: _fmtHm(best.endMs) };
}

// 按 start 排序的 bullet 数组（log-details 逐条）→ 最长连续同一 project 段。
// 连续定义：project 不变 且 相邻 bullet 间隔 ≤45 分钟（对齐 main.js 分段语义）。
function _longestFocusFromBullets(bullets) {
  if (!Array.isArray(bullets) || !bullets.length) return null;
  var sorted = bullets.slice().sort(function (a, b) {
    var ta = _hmMinOfDay(a && a.start), tb = _hmMinOfDay(b && b.start);
    if (isNaN(ta)) return isNaN(tb) ? 0 : 1;
    if (isNaN(tb)) return -1;
    return ta - tb;
  });
  var best = null, cur = null;
  for (var i = 0; i < sorted.length; i++) {
    var b = sorted[i] || {};
    var proj = String(b.project || '未知');
    var startMin = _hmMinOfDay(b.start), endMin = _hmMinOfDay(b.end);
    // 持久化的 section bullets 不含 totalMinutes（见 main.js _buildSections），
    // 时长须由 start/end 的 HH:MM 差值推算。
    var mins = Math.max(0, Number(b.totalMinutes) || 0);
    if (mins === 0 && !isNaN(startMin) && !isNaN(endMin) && endMin > startMin) mins = endMin - startMin;
    var contiguous = false;
    if (cur && proj === cur.project) {
      if (isNaN(startMin) || isNaN(cur.endMin)) contiguous = true;   // 时间不可解析 → 按列表相邻视为连续
      else contiguous = (startMin - cur.endMin) <= _FOCUS_GAP_MIN;
    }
    if (!cur || proj !== cur.project || !contiguous) {
      if (cur && (best === null || cur.minutes > best.minutes)) best = cur;
      cur = { project: proj, minutes: 0, startMin: startMin, endMin: endMin, start: b.start, end: b.end };
    } else {
      cur.endMin = endMin;
      cur.end = b.end;
    }
    cur.minutes += mins;
  }
  if (cur && (best === null || cur.minutes > best.minutes)) best = cur;
  if (!best) return null;
  return { project: best.project, minutes: best.minutes, start: best.start || '', end: best.end || '' };
}

// section 未持久化 dominantCategory，从其 bullets 中取出现最多的 category。
function _sectionCategory(sec) {
  var bullets = Array.isArray(sec.bullets) ? sec.bullets : [];
  var freq = {};
  for (var i = 0; i < bullets.length; i++) {
    var c = String((bullets[i] && bullets[i].category) || '未知');
    freq[c] = (freq[c] || 0) + 1;
  }
  var bestCat = '未知', bestN = -1;
  for (var k in freq) {
    if (Object.prototype.hasOwnProperty.call(freq, k) && freq[k] > bestN) { bestN = freq[k]; bestCat = k; }
  }
  return bestCat;
}

// 空聚合结构单一来源（每次新建，避免共享引用被调用方污染）
function _zeroAgg() {
  return { activeMinutes: 0, screenshotCount: 0, projectCount: 0, categoryBreakdown: {}, projectBreakdown: {}, softwareTop: [], longestFocus: null, blockCount: 0 };
}
// aggregateRange.totals 的空结构：复用 _zeroAgg，剔除仅适用于单日的 longestFocus
function _zeroTotals() {
  var a = _zeroAgg();
  delete a.longestFocus;
  return a;
}

async function _readLogDetail(dayKey) {
  var DIRENC = require('./dirEncrypt'); // 目录级可选 AES-GCM 加密（P3）：日志详情读取透明解密
  var p = path.join(C.LOG_DETAIL_DIR, dayKey + '.json');
  try {
    var r = await DIRENC.readJson(p);
    var d = r.value;
    if (d && typeof d === 'object' && (Array.isArray(d.sections) || (d.overview && typeof d.overview === 'object'))) return d;
    return null;
  } catch (e) { return null; }
}

function _toSoftwareTop(swFreq) {
  return Object.keys(swFreq).map(function (n) { return { name: n, count: swFreq[n] }; })
    .sort(function (a, b) { return b.count - a.count; })
    .slice(0, C.TOP_N);
}

// log-details 路径聚合：sections[].totalMinutes 求和，project/category 按 dominantProject。
function _aggregateDayFromDetail(dayKey, detail, empty) {
  var sections = Array.isArray(detail.sections) ? detail.sections : [];
  var catBreak = {}, projBreak = {}, swFreq = {}, projSet = {};
  var bullets = [];
  var activeMinutes = 0, screenshotCount = 0, bulletTotal = 0;
  for (var i = 0; i < sections.length; i++) {
    var sec = sections[i] || {};
    var tm = Math.max(0, Number(sec.totalMinutes) || 0);
    activeMinutes += tm;
    screenshotCount += Math.max(0, Number(sec.screenshotCount) || 0);
    var proj = String(sec.dominantProject || '未知');
    projSet[proj] = true;
    projBreak[proj] = (projBreak[proj] || 0) + tm;
    var cat = _sectionCategory(sec);
    catBreak[cat] = (catBreak[cat] || 0) + tm;
    var sb = Array.isArray(sec.bullets) ? sec.bullets : [];
    bulletTotal += sb.length;
    for (var j = 0; j < sb.length; j++) {
      var b = sb[j] || {};
      if (Array.isArray(b.software)) {
        for (var k = 0; k < b.software.length; k++) {
          var sw = b.software[k];
          if (sw && typeof sw === 'string') swFreq[sw] = (swFreq[sw] || 0) + 1;
        }
      }
      bullets.push(b);
    }
  }
  // sections 为空但 overview 存在 → 采用 overview 合计
  if (sections.length === 0 && detail.overview && typeof detail.overview === 'object') {
    activeMinutes = Math.max(activeMinutes, Number(detail.overview.activeMinutes) || 0);
    screenshotCount = Math.max(screenshotCount, Number(detail.overview.screenshotCount) || 0);
  }
  var blockCount = (Number(detail.blockCount) > 0) ? Number(detail.blockCount) : bulletTotal;
  return {
    activeMinutes: activeMinutes,
    screenshotCount: screenshotCount,
    projectCount: Object.keys(projSet).length,
    categoryBreakdown: catBreak,
    projectBreakdown: projBreak,
    softwareTop: _toSoftwareTop(swFreq),
    longestFocus: _longestFocusFromBullets(bullets),
    blockCount: blockCount
  };
}

// summaries 回退路径聚合：每块时长 = timeRange 解析（无则默认 BLOCK_MINUTES）。
function _aggregateDayFromSummaries(dayKey, norm, empty) {
  var sorted = norm.slice().sort(function (a, b) {
    var ta = _blockStartMs(a && a.block), tb = _blockStartMs(b && b.block);
    if (isNaN(ta)) return isNaN(tb) ? 0 : 1;
    if (isNaN(tb)) return -1;
    return ta - tb;
  });
  var catBreak = {}, projBreak = {}, swFreq = {}, projSet = {};
  var activeMinutes = 0, screenshotCount = 0;
  for (var i = 0; i < sorted.length; i++) {
    var b = sorted[i] || {};
    var mins = _blockMinutes(b);
    activeMinutes += mins;
    screenshotCount += Math.max(0, Number(b.recordCount) || 0);
    var proj = String(b.project || '未知');
    var cat = String(b.category || '未知');
    projSet[proj] = true;
    projBreak[proj] = (projBreak[proj] || 0) + mins;
    catBreak[cat] = (catBreak[cat] || 0) + mins;
    if (Array.isArray(b.software)) {
      for (var k = 0; k < b.software.length; k++) {
        var sw = b.software[k];
        if (sw && typeof sw === 'string') swFreq[sw] = (swFreq[sw] || 0) + 1;
      }
    }
  }
  return {
    activeMinutes: activeMinutes,
    screenshotCount: screenshotCount,
    projectCount: Object.keys(projSet).length,
    categoryBreakdown: catBreak,
    projectBreakdown: projBreak,
    softwareTop: _toSoftwareTop(swFreq),
    longestFocus: _longestFocusFromBlocks(sorted),
    blockCount: sorted.length
  };
}

// 单日统计：优先 log-details，无则回退 summaries。任何异常都返回空结构。
// 可选 preloadedNorm：调用方已 loadSummaries + _applyCustomize 的归一化块数组，
// 无 log-details 时直接由此聚合，跳过重复读盘与覆盖重放（aggregateBy 无过滤路径复用）。
async function aggregateDay(dayKey, preloadedNorm) {
  if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return _zeroAgg();
  try {
    var detail = await _readLogDetail(dayKey);
    if (detail) return _aggregateDayFromDetail(dayKey, detail, _zeroAgg());
  } catch (e) { /* 回退 summaries */ }
  try {
    // 预归一化 summaries 复用：传入数组即视为已归一化，空数组等价于原空回退。
    if (Array.isArray(preloadedNorm)) {
      return preloadedNorm.length ? _aggregateDayFromSummaries(dayKey, preloadedNorm, _zeroAgg()) : _zeroAgg();
    }
    var summs = await loadSummaries(dayKey);
    var norm = await _applyCustomize(summs);
    if (!norm.length) return _zeroAgg();
    return _aggregateDayFromSummaries(dayKey, norm, _zeroAgg());
  } catch (e) {
    console.error('[analytics.aggregateDay] error for', dayKey, _sanitizeError(e));
    return _zeroAgg();
  }
}

// 生成 [fromDay, toDay]（含端点）的 dayKey 列表，非法/倒序返回 []。
// 遍历逻辑委托共享 helpers.rangeDayKeys（单一来源，消除与 export._rangeKeys 的重复）。
function _rangeDayKeys(fromDay, toDay) { return rangeDayKeys(fromDay, toDay); }

function _mergeMinutes(target, src) {
  for (var k in src) {
    if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = (target[k] || 0) + (Number(src[k]) || 0);
  }
}

function _mergeSoftwareTotals(existing, incoming) {
  var m = {};
  for (var i = 0; i < existing.length; i++) if (existing[i] && existing[i].name) m[existing[i].name] = Number(existing[i].count) || 0;
  for (var j = 0; j < incoming.length; j++) {
    var sw = incoming[j];
    if (sw && sw.name) m[sw.name] = (m[sw.name] || 0) + (Number(sw.count) || 0);
  }
  return Object.keys(m).map(function (n) { return { name: n, count: m[n] }; })
    .sort(function (a, b) { return b.count - a.count; });
}

// 区间统计：逐日 aggregateDay，单日失败跳过；totals 为全字段合计。
async function aggregateRange(fromDay, toDay) {
  var days = _rangeDayKeys(fromDay, toDay);
  var result = { days: [], totals: _zeroTotals(), perDay: [] };
  var projectSet = new Set(); // 去重跨日同名项目，避免每出现一天重复计数
  // 有界并发逐日聚合：与 getHeatmapData 一致，由 helpers.mapLimit 限制并发读盘，
  // 避免区间内全部日期串行 await aggregateDay 拖慢秒级 I/O。
  var aggs = await mapLimit(days, DEFAULT_BATCH_CONCURRENCY, async dk => {
    var agg = null;
    try { agg = await aggregateDay(dk); } catch (e) { agg = null; }
    return { dk: dk, agg: agg };
  });
  for (var i = 0; i < aggs.length; i++) {
    var dk = aggs[i].dk;
    var agg = aggs[i].agg;
    if (!agg || typeof agg !== 'object') continue; // 单日失败跳过
    var row = { dayKey: dk };
    for (var key in agg) {
      if (Object.prototype.hasOwnProperty.call(agg, key)) row[key] = agg[key];
    }
    result.days.push(row);
    result.totals.activeMinutes += Number(agg.activeMinutes) || 0;
    result.totals.screenshotCount += Number(agg.screenshotCount) || 0;
    var pb = agg.projectBreakdown || {};
    for (var p in pb) if (Object.prototype.hasOwnProperty.call(pb, p)) projectSet.add(p);
    result.totals.blockCount += Number(agg.blockCount) || 0;
    _mergeMinutes(result.totals.categoryBreakdown, agg.categoryBreakdown || {});
    _mergeMinutes(result.totals.projectBreakdown, agg.projectBreakdown || {});
    result.totals.softwareTop = _mergeSoftwareTotals(result.totals.softwareTop, agg.softwareTop || []);
    var catCopy = {};
    _mergeMinutes(catCopy, agg.categoryBreakdown || {});
    result.perDay.push({ dayKey: dk, activeMinutes: Number(agg.activeMinutes) || 0, categoryBreakdown: catCopy });
  }
  result.totals.projectCount = projectSet.size; // 区间内按项目名去重，而非逐日累加
  return result;
}

function _deltaMap(ma, mb, out) {
  var keys = {};
  for (var k in ma) if (Object.prototype.hasOwnProperty.call(ma, k)) keys[k] = true;
  for (var k in mb) if (Object.prototype.hasOwnProperty.call(mb, k)) keys[k] = true;
  for (var k in keys) out[k] = (Number(ma[k]) || 0) - (Number(mb[k]) || 0);
  return out;
}

// 双日对比：a 减 b（activeDelta = a.activeMinutes - b.activeMinutes，分类/项目同理）。
async function compareDay(a, b) {
  var ea = _zeroAgg(), eb = _zeroAgg();
  try { var da = await aggregateDay(a); if (da && typeof da === 'object') ea = da; } catch (e) { /* 保持空 */ }
  try { var db = await aggregateDay(b); if (db && typeof db === 'object') eb = db; } catch (e) { /* 保持空 */ }
  var categoryDeltas = {};
  _deltaMap(ea.categoryBreakdown || {}, eb.categoryBreakdown || {}, categoryDeltas);
  var projectDeltas = {};
  _deltaMap(ea.projectBreakdown || {}, eb.projectBreakdown || {}, projectDeltas);
  return {
    activeDelta: (Number(ea.activeMinutes) || 0) - (Number(eb.activeMinutes) || 0),
    categoryDeltas: categoryDeltas,
    projectDeltas: projectDeltas
  };
}

// 单日最长连续专注段（summaries 块级，project 已别名归一）。
async function longestFocusStreak(dayKey) {
  try {
    var summs = await loadSummaries(dayKey);
    var norm = await _applyCustomize(summs);
    return _longestFocusFromBlocks(norm);
  } catch (e) {
    console.error('[analytics.longestFocusStreak] error for', dayKey, _sanitizeError(e));
    return null;
  }
}

// 单日「屏幕之外」时段：取当日块（loadSummaries 已按块时间排序，此处再防御性重排），
// 相邻块的间隔 = 后块开始 − 前块结束（前块结束 = 前块开始 + 块时长，块开始由 block key
// yyyy-MM-dd_HH-mm 解析，完全杜绝位置/文件名猜测）。间隔 > 30 分钟即视为屏幕关闭/离开
// 时段，返回 {start=前块结束, end=后块开始, gapMinutes=间隔分钟}；不足 30min 不计，
// 无块或解析异常一律返回 []。任何异常不向调用方 throw。
async function screenOffGaps(dayKey) {
  try {
    var summs = await loadSummaries(dayKey);
    var sorted = (Array.isArray(summs) ? summs : []).slice().sort(function (a, b) {
      var ta = _blockStartMs(a && a.block), tb = _blockStartMs(b && b.block);
      if (isNaN(ta)) return isNaN(tb) ? 0 : 1;
      if (isNaN(tb)) return -1;
      return ta - tb;
    });
    var out = [];
    for (var i = 1; i < sorted.length; i++) {
      var prev = sorted[i - 1] || {};
      var next = sorted[i] || {};
      var prevStart = _blockStartMs(prev.block);
      var nextStart = _blockStartMs(next.block);
      if (isNaN(prevStart) || isNaN(nextStart)) continue;
      var prevEnd = prevStart + _blockMinutes(prev) * 60000;
      var gapMinutes = Math.round((nextStart - prevEnd) / 60000);
      if (gapMinutes <= 30) continue;
      out.push({ start: _fmtHm(prevEnd), end: _fmtHm(nextStart), gapMinutes: gapMinutes });
    }
    return out;
  } catch (e) {
    console.error('[analytics.screenOffGaps] error for', dayKey, _sanitizeError(e));
    return [];
  }
}

// ── 时间线 / 今日回顾（log-details 时间线）─────────────────────────────────
// timeline 扫描 log-details + summaries + diaries + manual-notes + imported 五目录
// yyyy-MM-dd.json 的并集 dayKey（与 summary.listDataDates 口径一致），按 dayKey 降序；
// 有 overview 的天取 overview 的 activeMinutes/screenshotCount/autoSummary；log-details 缺失
// 或无 overview 的天回退 summaries 合成（activeMinutes=Σ块时长、screenshotCount=ΣrecordCount、
// autoSummary 取当日日记 summary，与 aggregateDay 回退口径一致）；仅存在于 diary / manual-notes /
// imported 的影子天则合成 activeMinutes=0、autoSummary 取自手动补记/导入内容的回退条目。
// 目录缺失或任何异常返回 []，绝不向调用方 throw。onThisDay 基于 timeline 结果按 MM-DD 分组
// （同月日跨年成组），每组 years 按年份升序。

const _WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// dayKey "yyyy-MM-dd" → "M月D日 周X"（本地日期/星期）
// 时区口径：ISO date-only 字符串会被 new Date() 按 UTC 解析，再取本地 getDate/getMonth/getDay
// 在 UTC 负偏移时区（UTC-1..-12）会偏移到前一天。与 weekRange/monthRange 一致用 'T00:00:00'
// 本地解析，保证时间线标签与聚合窗口口径统一。
function _timelineDateLabel(dayKey) {
  var d = new Date(dayKey + 'T00:00:00');
  if (isNaN(d.getTime())) return dayKey;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + _WEEKDAY_CN[d.getDay()];
}

// 「影子天」autoSummary 合成：仅存在于 manual-notes/imported（无 log-details overview、
// summaries 无块）的天，从手动补记（title/content）与导入条目（description）拼一行摘要；
// 两源皆空返回 ''，绝不 throw。
async function _summaryFromManualImported(dayKey) {
  var parts = [];
  try {
    var notes = await listManualNotes(dayKey);
    if (Array.isArray(notes)) {
      for (var ni = 0; ni < notes.length; ni++) {
        var n = notes[ni] || {};
        if (n.title && typeof n.title === 'string' && n.title) parts.push(PRIV.maskText(n.title));
        if (n.content && typeof n.content === 'string' && n.content) parts.push(PRIV.maskText(n.content));
      }
    }
  } catch (e) { /* 手动补记读取异常不阻断 */ }
  try {
    var entries = await readImportedEntries(dayKey);
    if (Array.isArray(entries)) {
      for (var ei = 0; ei < entries.length; ei++) {
        var en = entries[ei] || {};
        if (en.description && typeof en.description === 'string' && en.description) parts.push(PRIV.maskText(en.description));
      }
    }
  } catch (e) { /* 导入条目读取异常不阻断 */ }
  return parts.join('；').slice(0, 500);
}

// 全量日志详情时间线：按日降序，返回 [{dayKey, dateLabel, activeMinutes, screenshotCount, autoSummary}]
async function timeline() {
  try {
    // 枚举 log-details + summaries + diaries + manual-notes + imported 五目录 yyyy-MM-dd.json
    // 的并集 dayKey（与 summary.listDataDates 枚举口径一致），避免只有 summaries/日记/手动补记/
    // 导入、尚未组织 log-details JSON 的天从时间线与「今日回顾」中消失（与 aggregateDay 回退口径一致）。
    var dirs = [C.LOG_DETAIL_DIR, C.SUMM_DIR, C.DIARY_DIR, path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes'), path.join(C.LOG_DETAIL_DIR, '..', 'imported')];
    var seen = {};
    var dayKeys = [];
    for (var di = 0; di < dirs.length; di++) {
      var names;
      try { names = await fsp.readdir(dirs[di]); } catch (e) { continue; }
      for (var ni = 0; ni < names.length; ni++) {
        var m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(names[ni]);
        if (!m || seen[m[1]]) continue;
        seen[m[1]] = true;
        dayKeys.push(m[1]);
      }
    }
    // 压缩归档日期并集：compress-date-data + delete-date-screenshots 后，某些天的原始
    // 小时目录已删除，该日期仅存于 <dayKey>_screenshots.zip / <yyyy-MM>.zip。与
    // summary.listDataDates()/computeStorageStats()/search 索引的枚举口径对齐，把这些
    // 归档-only 日期也纳入时间线/今日回顾（activeMinutes 取 summaries/diary 若存在否则 0）。
    var archivedOnly = {};
    var archivedDays = [];
    try { archivedDays = await listCompressedArchives(); } catch (e) { archivedDays = []; }
    for (var ad = 0; ad < archivedDays.length; ad++) {
      var adk = archivedDays[ad];
      if (seen[adk]) continue;
      seen[adk] = true;
      archivedOnly[adk] = true;
      dayKeys.push(adk);
    }
    dayKeys.sort().reverse();
    var out = [];
    for (var i = 0; i < dayKeys.length; i++) {
      var dk = dayKeys[i];
      var detail = await _readLogDetail(dk);
      if (detail && detail.overview && typeof detail.overview === 'object') {
        var ov = detail.overview;
        out.push({
          dayKey: dk,
          dateLabel: _timelineDateLabel(dk),
          activeMinutes: Math.max(0, Number(ov.activeMinutes) || 0),
          screenshotCount: Math.max(0, Number(ov.screenshotCount) || 0),
          autoSummary: typeof ov.autoSummary === 'string' ? PRIV.maskText(ov.autoSummary) : ''
        });
        continue;
      }
      // log-details 缺失/无 overview → 回退 summaries 合成（与 aggregateDay 同源）：
      // activeMinutes = Σ块时长，screenshotCount = ΣrecordCount，autoSummary 取当日日记 summary。
      var summs = await loadSummaries(dk);
      var activeMinutes = 0, screenshotCount = 0;
      if (Array.isArray(summs) && summs.length) {
        var norm = [];
        try { norm = await _applyCustomize(summs); } catch (e) { norm = summs; }
        if (Array.isArray(norm) && norm.length) {
          for (var bi = 0; bi < norm.length; bi++) {
            var b = norm[bi] || {};
            activeMinutes += _blockMinutes(b);
            screenshotCount += Math.max(0, Number(b.recordCount) || 0);
          }
        }
      }
      var autoSummary = '';
      try {
        var diary = await loadDiary(dk);
        if (diary && typeof diary.summary === 'string' && diary.summary) autoSummary = PRIV.maskText(diary.summary);
      } catch (e) { /* 无日记不阻断 */ }
      // 影子天回退：summaries 无块（该天仅存在于 diary / manual-notes / imported）→ 由
      // 手动补记/导入内容合成 autoSummary（activeMinutes=0），与 listDataDates 枚举口径一致，
      // 使这类天在时间线 / 今日回顾中可见。
      if (!autoSummary && !activeMinutes) {
        autoSummary = await _summaryFromManualImported(dk);
      }
      if (!activeMinutes && !screenshotCount && !autoSummary) {
        // 归档-only 天（三源皆空）：compress-date-data + delete-date-screenshots 后原始
        // 小时目录已删，summaries/diary/manual/imported 亦无内容 → 仍产出合成行，
        // 注明数据存于压缩归档，使该日期在时间线/今日回顾中可见。
        if (!archivedOnly[dk]) continue;
        autoSummary = dk + ' 数据已压缩归档（原始小时数据/截图存于压缩包，见 SSA_压缩归档）';
      }
      out.push({
        dayKey: dk,
        dateLabel: _timelineDateLabel(dk),
        activeMinutes: activeMinutes,
        screenshotCount: screenshotCount,
        autoSummary: autoSummary
      });
    }
    return out;
  } catch (e) {
    console.error('[analytics.timeline] error:', _sanitizeError(e));
    return [];
  }
}

// 按 MM-DD 分组的时间线（同月日跨年成组）：years 按年份升序。
async function onThisDay() {
  try {
    var rows = await timeline();
    var groups = {};
    var order = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var mmdd = r.dayKey.substring(5);
      if (!groups[mmdd]) { groups[mmdd] = {}; order.push(mmdd); }
      var year = r.dayKey.substring(0, 4);
      if (!groups[mmdd][year]) groups[mmdd][year] = [];
      groups[mmdd][year].push(r);
    }
    var out = [];
    for (var j = 0; j < order.length; j++) {
      var md = order[j];
      var years = Object.keys(groups[md]).sort();
      var yearList = [];
      for (var k = 0; k < years.length; k++) {
        var day = groups[md][years[k]][0];
        yearList.push({ year: years[k], dayKey: day.dayKey, activeMinutes: day.activeMinutes, autoSummary: day.autoSummary });
      }
      out.push({ monthDay: md, years: yearList });
    }
    return out;
  } catch (e) {
    console.error('[analytics.onThisDay] error:', _sanitizeError(e));
    return [];
  }
}

// ── 年度日历热力图 (P1) ─────────────────────────────────────────────────
// getYearHeatmap(year)：GitHub 风格年度活动强度数据源。复用 aggregateDay
// （log-details 优先、summaries 回退、全程容错），逐日聚合全年，输出每日
// activeMinutes/blockCount/screenshotCount/projectCount 供渲染层 7xN 周网格
// 色阶映射。60s 内存缓存 + 默认值回退：非法/缺失年份回退当前年；任何异常
// 返回空结构，绝不向调用方 throw（容错铁律）。

var YEAR_HEATMAP_TTL_MS = 60000;          // 年热力图内存缓存 TTL
var _yearHeatCache = null;                // { year, ts, data, epoch, dayKeys }

// ── 显式缓存失效（epoch 代际计数器）──
// 应用内数据写入路径（main.js _markStorageStatsStale / set-data-dir）调用 invalidateCaches()
// 递增 _dataEpoch；所有内存缓存条目都带 epoch 戳，命中要求 epoch 匹配——使失效即时生效，
// 且与「填充与失效竞态」的 TOCTOU 无关：失效后新填充的条目带新 epoch，旧条目即便在途也无法命中。
var _dataEpoch = 0;

// 有界新鲜度探针：手动改 JSON 会绕过应用写入路径、无法触发 invalidateCaches()，用轻量 mtime
// 复核兜底——采样首/中/末三个日期的 summaries + log-details 文件（keys 数组为升序日期）。
// 只采样末尾一天无法发现「编辑区间中间某天」的手动修改（如改热力图中间某天数据），
// 采样三点覆盖首/中/末，命中代价 ≤6 次 fs.stat 可忽略，仍能捕获编辑中间日期的场景；
// 应用内写入仍由 epoch 即时失效，60s TTL 作为最坏情况下限。返回 true = 存在比缓存时间更新的源文件。
// knownSourceDays（可选 Set）：缓存构建时「该日有 summaries/log-details 源文件」的 dayKey 集合。
// 采样日 stat 抛 ENOENT 且该日在集合中 → 源文件被删除 → 也返回 true 强制重算，避免缓存继续
// 展示已删除日的旧数据（最长滞后 60s TTL）。从未有数据的天不在集合中，不会误触发失效。
async function _sourcesNewerThan(keys, sinceMs, knownSourceDays) {
  if (!Array.isArray(keys) || !keys.length) return false;
  var sampleIdx = [0, Math.floor((keys.length - 1) / 2), keys.length - 1];
  for (var s = 0; s < sampleIdx.length; s++) {
    var dk = keys[sampleIdx[s]];
    if (typeof dk !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
    var probes = [path.join(C.SUMM_DIR, dk + '.json'), path.join(C.LOG_DETAIL_DIR, dk + '.json')];
    var probesAllENOENT = true; // 该日全部 probe 都缺失才算「源文件被删除」
    for (var i = 0; i < probes.length; i++) {
      try {
        var st = await fsp.stat(probes[i]);
        probesAllENOENT = false;
        if (st.mtimeMs > sinceMs) return true;
      } catch (e) {
        // 单个 probe 缺失不判删除：summaries 缺但 log-details 仍在 → 该日仍有数据
      }
    }
    // 仅当该日 summaries + log-details 全部缺失且构建时有源文件 → 文件被删除 → 强制重算。
    // 否则热力图/聚合缓存会在 60s TTL 内每次命中都重算（knownSourceDays 仍含该日），缓存被永久禁用。
    if (probesAllENOENT && knownSourceDays && knownSourceDays.has(dk)) return true;
  }
  return false;
}

// 年份归一化：仅接受 [2000, 2100] 的整数，否则回退当前年。
function _normalizeYear(year) {
  var y = Number(year);
  if (typeof year === 'string' && /^\d{4}$/.test(year.trim())) y = parseInt(year, 10);
  if (Number.isInteger(y) && y >= 2000 && y <= 2100) return y;
  return new Date().getFullYear();
}

async function getYearHeatmap(year) {
  var y = _normalizeYear(year);
  var startDay = y + '-01-01';
  var endDay = y + '-12-31';
  var empty = { year: y, startDay: startDay, endDay: endDay, days: [], maxActiveMinutes: 0, activeDays: 0 };
  try {
    var now = Date.now();
    // 显式失效 + 60s TTL + 有界新鲜度复核：epoch 不匹配（应用内写入）→ 过期 → 源文件被
    // 手动改新，任一命中即重算；否则直接复用，避免重复逐日扫描。
    if (_yearHeatCache && _yearHeatCache.year === y
        && _yearHeatCache.epoch === _dataEpoch
        && (now - _yearHeatCache.ts) < YEAR_HEATMAP_TTL_MS) {
      if (!(await _sourcesNewerThan(_yearHeatCache.dayKeys, _yearHeatCache.ts, _yearHeatCache.knownSourceDays))) return _yearHeatCache.data;
    }
    var dayKeys = _rangeDayKeys(startDay, endDay);
    var days = [];
    var maxActiveMinutes = 0, activeDays = 0;
    // 有界并发逐日聚合：与 getHeatmapData 一致，由 helpers.mapLimit 限制并发读盘，
    // 避免 366 天串行 await aggregateDay 拖慢整年热力图。
    var aggs = await mapLimit(dayKeys, DEFAULT_BATCH_CONCURRENCY, async dk => {
      var agg = null;
      try { agg = await aggregateDay(dk); } catch (e) { agg = null; }   // 单日失败跳过，绝不 throw
      return { dk: dk, agg: agg };
    });
    for (var i = 0; i < aggs.length; i++) {
      var dk = aggs[i].dk;
      var agg = aggs[i].agg;
      var activeMinutes = Math.max(0, Number(agg && agg.activeMinutes) || 0);
      if (activeMinutes > 0) activeDays++;
      if (activeMinutes > maxActiveMinutes) maxActiveMinutes = activeMinutes;
      days.push({
        dayKey: dk,
        activeMinutes: activeMinutes,
        blockCount: Math.max(0, Number(agg && agg.blockCount) || 0),
        screenshotCount: Math.max(0, Number(agg && agg.screenshotCount) || 0),
        projectCount: Math.max(0, Number(agg && agg.projectCount) || 0)
      });
    }
    var data = { year: y, startDay: startDay, endDay: endDay, days: days, maxActiveMinutes: maxActiveMinutes, activeDays: activeDays };
    // knownSourceDays：缓存构建时「当日有源文件（blockCount>0）」的 dayKey 集合，供 _sourcesNewerThan
    // 探测「文件被删除」（采样日 stat ENOENT 且曾在集合中 → 强制重算），避免缓存展示已删除日旧数据。
    var knownSourceDays = new Set();
    for (var kdi = 0; kdi < days.length; kdi++) {
      if ((days[kdi].blockCount || 0) > 0) knownSourceDays.add(days[kdi].dayKey);
    }
    _yearHeatCache = { year: y, ts: now, data: data, epoch: _dataEpoch, dayKeys: dayKeys, knownSourceDays: knownSourceDays };
    return data;
  } catch (e) {
    console.error('[analytics.getYearHeatmap] error for', y, _sanitizeError(e));
    return empty;
  }
}

// ── 多维统计聚合引擎 (P2) ─────────────────────────────────────────────
// aggregateBy(dayKeys, groupBy, filters) → Promise<聚合结果>。多维 group-by 聚合：
//   groupBy ∈ project|category|tag|day|week|month（非法回退 'day'）；
//   filters = { project?, category?, tag?, text? }（空串=不过滤，大小写不敏感子串匹配）。
// 数据源与既有块级统计同源：loadSummaries + _applyCustomize（项目别名/分类覆盖/当日标签），
// 与 getDashboardData / getHeatmapData / getHourlyToday 的块级口径完全一致（每块 BLOCK_MINUTES）。
// 同时逐日调用 aggregateDay（log-details 优先）产出 statsTotals/statsDays —— 无过滤时
// statsTotals 与 get-range-stats 的 totals 数值一致，满足「与现有 stats 数值一致性」；
// 有过滤时组内统计以块级 totals 为准（aggregateDay 无法按过滤条件重放，仅作参考）。
// 60s 内存节流缓存：键 = groupBy + 过滤签名 + dayKeys 列表，命中且未过期直接复用。
// 全部容错：无数据 / 单日异常 / 非法入参一律回退空结构与 0，绝不向调用方 throw。

var AGG_TTL_MS = 60000;               // 多维聚合内存缓存 TTL
var AGG_MAX_DAYS = 366;               // 单次聚合最大天数（一年），防失控
var MAX_AGG_CACHE_ENTRIES = 24;       // 聚合缓存 LRU 上限（条），与 main.js _dirCache 同语义
var _aggCache = new Map();            // cacheKey → { ts, data }

var _AGG_GROUPS = ['project', 'category', 'tag', 'day', 'week', 'month'];

function _normalizeAggGroup(g) {
  return (_AGG_GROUPS.indexOf(g) !== -1) ? g : 'day';
}

function _aggFiltersNormalize(f) {
  var src = (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
  return {
    project: (typeof src.project === 'string') ? src.project : '',
    category: (typeof src.category === 'string') ? src.category : '',
    tag: (typeof src.tag === 'string') ? src.tag : '',
    text: (typeof src.text === 'string') ? src.text : ''
  };
}

function _aggFilterActive(f) {
  return !!(f && (f.project || f.category || f.tag || f.text));
}

// 过滤串小写化预计算：filter 在整个聚合调用期间恒定，仅预做一次；
// 热路径块循环只小写化每块字段，避免对不变值重复 toLowerCase（年区间 ~17k 块场景）。
function _aggFiltersLower(f) {
  return {
    project: f.project ? f.project.toLowerCase() : '',
    category: f.category ? f.category.toLowerCase() : '',
    tag: f.tag ? f.tag.toLowerCase() : '',
    text: f.text ? f.text.toLowerCase() : ''
  };
}

// 块级过滤：项目/分类为大小写不敏感子串匹配，标签要求块内任一带匹配，关键词匹配 description。
// lf = 由 _aggFiltersLower 预小写化的过滤串（勿直接传原始 f，否则丢失预计算收益）。
function _blockMatchesFilter(b, lf) {
  if (lf.project) {
    var p = String(b.project || '');
    if (p.toLowerCase().indexOf(lf.project) === -1) return false;
  }
  if (lf.category) {
    var c = String(b.category || '');
    if (c.toLowerCase().indexOf(lf.category) === -1) return false;
  }
  if (lf.tag) {
    var tags = Array.isArray(b.tags) ? b.tags : [];
    var hit = false;
    for (var i = 0; i < tags.length; i++) {
      if (String(tags[i] || '').toLowerCase().indexOf(lf.tag) !== -1) { hit = true; break; }
    }
    if (!hit) return false;
  }
  if (lf.text) {
    var d = String(b.description || '');
    if (d.toLowerCase().indexOf(lf.text) === -1) return false;
  }
  return true;
}

// 标签清洗：优先 tags.sanitizeTag（与看板口径一致），缺失降级 trim。
function _aggSanitizeTag(t) {
  try {
    var tags = require('./tags');
    if (tags && typeof tags.sanitizeTag === 'function') return tags.sanitizeTag(t);
  } catch (e) { /* 降级 */ }
  if (typeof t !== 'string') return '';
  return t.trim();
}

// 单块的组键数组：project/category/day/week/month 各一；tag 维度一个块可能命中多个标签。
function _aggGroupKeys(b, groupBy, dk) {
  if (groupBy === 'project') return [String(b.project || '未知')];
  if (groupBy === 'category') return [String(b.category || '未知')];
  if (groupBy === 'day') return [dk];
  if (groupBy === 'week') { var wk = _weekKeyOf(dk); return wk ? [wk] : []; }
  if (groupBy === 'month') return [dk.substring(0, 7)];
  var tags = Array.isArray(b.tags) ? b.tags : [];
  var out = [];
  var seen = {};
  for (var i = 0; i < tags.length; i++) {
    var t = _aggSanitizeTag(tags[i]);
    if (t && !seen[t]) { seen[t] = true; out.push(t); }
  }
  return out.length ? out : ['无标签'];
}

// 周键：所在周周一（yyyy-MM-dd，本地时间），跨年取周一所在自然年。
function _weekKeyOf(dk) {
  var d = new Date(dk + 'T00:00:00');
  if (isNaN(d.getTime())) return '';
  var offset = (d.getDay() + 6) % 7;   // 周一=0 … 周日=6
  var mon = new Date(d);
  mon.setDate(d.getDate() - offset);
  return mon.getFullYear() + '-' + zeroPad2(mon.getMonth() + 1) + '-' + zeroPad2(mon.getDate());
}

function _aggEmptyTotals() {
  return { activeMinutes: 0, blockCount: 0, recordCount: 0, screenshotCount: 0, dayCount: 0 };
}

// 合法化 + 排序 + 去重 dayKeys（yyyy-MM-dd），非法一律丢弃，上限 AGG_MAX_DAYS 天。
function _aggNormalizeDayKeys(dayKeys) {
  var out = [];
  var seen = {};
  if (Array.isArray(dayKeys)) {
    for (var i = 0; i < dayKeys.length; i++) {
      var dk = dayKeys[i];
      if (typeof dk !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
      if (seen[dk]) continue;
      seen[dk] = true;
      out.push(dk);
    }
  }
  out.sort();
  return out.slice(0, AGG_MAX_DAYS);
}

async function aggregateBy(dayKeys, groupBy, filters) {
  var gb = _normalizeAggGroup(groupBy);
  var f = _aggFiltersNormalize(filters);
  var lf = _aggFiltersLower(f); // 过滤串预小写化一次，块循环只做每块字段小写化
  var keys = _aggNormalizeDayKeys(dayKeys);
  var from = keys.length ? keys[0] : '';
  var to = keys.length ? keys[keys.length - 1] : '';
  var empty = { ok: true, groupBy: gb, from: from, to: to, dayKeys: keys, totals: _aggEmptyTotals(), statsTotals: _zeroTotals(), days: [], rows: [], filtered: _aggFilterActive(f), generatedAt: Date.now() };
  if (!keys.length) return empty;
  try {
    var cacheKey = gb + '|' + JSON.stringify(f) + '|' + keys.join(',');
    var now = Date.now();
    var hit = _aggCache.get(cacheKey);
    // 显式失效（epoch 匹配）+ 60s TTL + 有界新鲜度复核：任一不过关即重算
    if (hit && hit.epoch === _dataEpoch && (now - hit.ts) < AGG_TTL_MS) {
      if (!(await _sourcesNewerThan(keys, hit.ts, hit.knownSourceDays))) return hit.data;
    }
    var rowsMap = {};
    var totals = _aggEmptyTotals();
    var statsTotals = _zeroTotals();
    var projectSet = new Set(); // 跨日同名项目去重，统计唯一项目数
    var days = [];
    // aggSourceDays：无过滤时（唯一累计 statsTotals 的场景）记录「aggregateDay 返回非零」的天，
    // 供 knownSourceDays 使用——删除任何源文件日都强制重算，而非只探测过滤命中的 days 行。
    var aggSourceDays = new Set();
    for (var i = 0; i < keys.length; i++) {
      var dk = keys[i];
      var summs = await loadSummaries(dk);
      var norm = [];
      try { norm = await _applyCustomize(summs); } catch (e) { norm = summs; }
      var dayBlock = 0, dayActive = 0, dayRec = 0, dayShots = 0;
      for (var j = 0; j < norm.length; j++) {
        var b = norm[j] || {};
        if (!_blockMatchesFilter(b, lf)) continue;
        var mins = _blockMinutes(b);
        var rc = Number(b.recordCount);
        if (!(rc >= 0)) rc = 0;
        totals.activeMinutes += mins;
        totals.blockCount += 1;
        totals.recordCount += rc;
        totals.screenshotCount += rc;
        dayBlock += 1; dayActive += mins; dayRec += rc; dayShots += rc;
        var gks = _aggGroupKeys(b, gb, dk);
        for (var k = 0; k < gks.length; k++) {
          var gk = gks[k];
          var row = rowsMap[gk];
          if (!row) { row = rowsMap[gk] = { key: gk, activeMinutes: 0, blockCount: 0, recordCount: 0, screenshotCount: 0 }; }
          row.activeMinutes += mins;
          row.blockCount += 1;
          row.recordCount += rc;
          row.screenshotCount += rc;
        }
      }
      if (dayBlock > 0 || dayActive > 0) {
        days.push({ dayKey: dk, activeMinutes: dayActive, blockCount: dayBlock, recordCount: dayRec, screenshotCount: dayShots });
      }
      // 与现有 stats 面板同源的逐日 aggregateDay（log-details 优先）—— 无过滤时 statsTotals 数值一致
      if (!_aggFilterActive(f)) {
        var agg = null;
        try { agg = await aggregateDay(dk, norm); } catch (e) { agg = null; }
        if (agg && typeof agg === 'object') {
          // 记录有源文件日：aggregateDay 非零（activeMinutes/blockCount>0）说明该日有 summaries 或 log-details
          if ((Number(agg.activeMinutes) || 0) > 0 || (Number(agg.blockCount) || 0) > 0) aggSourceDays.add(dk);
          statsTotals.activeMinutes += Number(agg.activeMinutes) || 0;
          statsTotals.screenshotCount += Number(agg.screenshotCount) || 0;
          statsTotals.blockCount += Number(agg.blockCount) || 0;
          var aggp = agg.projectBreakdown || {};
          for (var pp in aggp) if (Object.prototype.hasOwnProperty.call(aggp, pp)) projectSet.add(pp);
          _mergeMinutes(statsTotals.categoryBreakdown, agg.categoryBreakdown || {});
          _mergeMinutes(statsTotals.projectBreakdown, agg.projectBreakdown || {});
        }
      }
    }
    statsTotals.projectCount = projectSet.size; // 唯一项目数（去重），与 aggregateRange 一致
    totals.dayCount = days.length;
    var rows = Object.keys(rowsMap).map(function (key) { return rowsMap[key]; })
      .sort(function (a, b) {
        if (b.activeMinutes !== a.activeMinutes) return b.activeMinutes - a.activeMinutes;
        return (a.key < b.key) ? -1 : (a.key > b.key ? 1 : 0);
      });
    var denom = Math.max(1, totals.activeMinutes || 1);
    for (var r = 0; r < rows.length; r++) rows[r].pct = Math.round(rows[r].activeMinutes / denom * 100);
    var data = { ok: true, groupBy: gb, from: from, to: to, dayKeys: keys, totals: totals, statsTotals: statsTotals, days: days, rows: rows, filtered: _aggFilterActive(f), generatedAt: now };
    if (rows.length) {
      // knownSourceDays：构建时「当日有源文件」集合，供 _sourcesNewerThan 探测文件删除。
      // 无过滤时用 aggSourceDays（覆盖全部 keys 的非零 aggregateDay 源日，与全局 statsTotals 口径一致），
      // 使删除任意源文件日都强制重算；有过滤时只能用过滤命中的 days 行（过滤相关性已知局限）。
      var aggKnown = aggSourceDays.size > 0 ? aggSourceDays : new Set();
      if (aggKnown.size === 0) {
        for (var aki = 0; aki < days.length; aki++) {
          if ((days[aki].blockCount || 0) > 0) aggKnown.add(days[aki].dayKey);
        }
      }
      _aggCache.set(cacheKey, { ts: now, data: data, epoch: _dataEpoch, knownSourceDays: aggKnown });
      // LRU 淘汰：超出上限时删除最旧（最先插入）条目，防止反复浏览统计时缓存无界增长
      if (_aggCache.size > MAX_AGG_CACHE_ENTRIES) {
        var oldest = _aggCache.keys().next().value;
        if (oldest !== undefined) _aggCache.delete(oldest);
      }
    }
    return data;
  } catch (e) {
    console.error('[analytics.aggregateBy] error', _sanitizeError(e));
    return empty;
  }
}

// ── 缓存失效入口 ──
// 清空 _yearHeatCache / _aggCache（60s 内存缓存）并递增 epoch 代际——即使旧条目在途/已被
// 重新写入，也因 epoch 不匹配而无法命中，使失效即时生效。dataRoot 切换 / 数据变更
// （导入/删除/还原/汇总重写）后必须调用，否则缓存会继续服务旧数据根或旧摘要内容，
// 与 summary.js invalidatePendingCache / main.js _markStorageStatsStale 同语义。
// main.js 已在 _markStorageStatsStale() 与 set-data-dir 路径接入本函数。
function invalidateCaches() {
  _dataEpoch++;
  _yearHeatCache = null;
  _aggCache = new Map();
}

module.exports = { getDashboardData, getHeatmapData, getHourlyToday, computeStorageStats, aggregateDay, aggregateRange, compareDay, longestFocusStreak, screenOffGaps, timeline, onThisDay, getYearHeatmap, aggregateBy, invalidateCaches };
