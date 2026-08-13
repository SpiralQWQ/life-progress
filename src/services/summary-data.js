// services/summary-data.js — 数据读写层（汇总 + 日记的共享存储访问）
// 轮4重构：从 services/summary.js 拆出（最底层，无内部文件依赖）；被 summary-diary / summary.js 单向引用
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const C = require('../config');
const { _summaryLock: _withLock, _atomicWriteJson } = require('./helpers');
const { blockToMs } = require('./date-utils-shared');
const DIRENC = require('./dir-encrypt'); // 目录级可选 AES-GCM 加密（P3）：日记读取/写盘透明加解密

// after each write so freshly written summaries are never masked.
const _summaryContentCache = new Map();
const _SUMMARY_CACHE_MAX = 64; // Bound memory for historical-dayKey dashboard lookups

function lockedLoad(dayKey) { return _withLock(dayKey, () => loadSummaries(dayKey), []); }

function withDayKeyLock(dayKey, fn) { return _withLock(dayKey, fn); }

function deepFreeze(v) {
  if (v === null || typeof v !== 'object' || Object.isFrozen(v)) return v;
  Object.freeze(v);
  for (const k of Object.getOwnPropertyNames(v)) deepFreeze(v[k]);
  return v;
}

async function loadSummaries(dayKey) {
  const p = path.join(C.SUMM_DIR, `${dayKey}.json`);
  try {
    // Fast path: stat only, return cached data when mtime is unchanged
    const cached = _summaryContentCache.get(dayKey);
    let st;
    try {
      st = await fsp.stat(p);
      // Return a defensive SHALLOW copy (.slice()) so callers cannot corrupt the
      // cached entry. Element references are shared with the cache, but every
      // cached object is deep-freezed at store time, so editing a returned field
      // (returned[0].project = 'x') throws in strict mode / no-ops in sloppy mode
      // instead of poisoning the cache and serving phantom un-persisted summaries
      // on later hits. Element replacement / push on the fresh slice (the only
      // in-place mutation — summarizeBlock) stays fully supported.
      if (cached && cached.mtimeMs === st.mtimeMs) return cached.data.slice();
    } catch {
      // File missing/removed — drop stale cache and behave like the read-error path
      _summaryContentCache.delete(dayKey);
      return [];
    }
    const raw = await fsp.readFile(p, 'utf-8');
    const data = JSON.parse(raw);
    // Schema validation: must be an array of objects each with a string `block` field
    if (Array.isArray(data)) {
      const valid = data.filter(s => s && typeof s.block === 'string');
      // Deduplicate by timestamp/block key (keep last occurrence) and validate sort
      // order by sorting chronologically using the parsed timestamp rather than
      // locale-dependent string collation.
      const seen = new Map();
      for (const s of valid) seen.set(s.block, s);
      const sorted = Array.from(seen.values()).sort((a, b) => {
        const ta = blockToMs(a.block);
        const tb = blockToMs(b.block);
        if (Number.isNaN(ta)) return Number.isNaN(tb) ? 0 : 1; // malformed keys go last
        if (Number.isNaN(tb)) return -1;
        return ta - tb;
      });
      if (_summaryContentCache.size >= _SUMMARY_CACHE_MAX) {
        _summaryContentCache.delete(_summaryContentCache.keys().next().value); // evict oldest
      }
      // Cache a deep-frozen copy so every cache hit can return a cheap O(1)
      // .slice() instead of an O(blocks) JSON serialize+deserialize round-trip.
      // The previous JSON.parse(JSON.stringify(...)) ran on EVERY hit — the mtime
      // gate eliminated disk I/O but still paid the deep-copy cost, which dominated
      // dashboard month-view aggregation (loadSummaries called up to 30x per
      // request) and scanPendingBlocks (today+yesterday every scan). Mutators are
      // audited safe: summarizeBlock only replaces array elements / pushes on the
      // returned slice; analytics _applyCustomize and customize.applyToSummaries
      // deep-clone before mutating — no caller mutates a frozen object in place.
      _summaryContentCache.set(dayKey, { mtimeMs: st.mtimeMs, data: deepFreeze(sorted) });
      // Return a shallow slice (not the frozen cached reference) so a caller
      // that replaces/pushes elements on a cache MISS cannot corrupt
      // _summaryContentCache either — matching the cache-hit fast path above.
      return sorted.slice();
    }
    console.error('[loadSummaries] invalid schema in', p, '— expected array of {block:string}, got', typeof data);
    return [];
  } catch (err) { console.error('[loadSummaries] error reading', p, err); return []; }
}

async function summariesState(dayKey) {
  const p = path.join(C.SUMM_DIR, `${dayKey}.json`);
  let exists = true;
  try { await fsp.access(p); } catch { exists = false; }
  if (!exists) return { exists: false, valid: false, count: 0, error: 'not_found' };
  try {
    const raw = await fsp.readFile(p, 'utf-8');
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) {
      return { exists: true, valid: false, count: 0, error: 'invalid_schema' };
    }
    // Count only entries loadSummaries would actually serve (string `block` field).
    const count = data.reduce((n, s) => n + (s && typeof s.block === 'string' ? 1 : 0), 0);
    return { exists: true, valid: true, count, error: null };
  } catch (err) {
    return { exists: true, valid: false, count: 0, error: 'parse_error' };
  }
}

async function saveSummaries(dayKey, data) {
  const dir = C.SUMM_DIR;
  await fsp.mkdir(dir, { recursive: true });
  await _atomicWriteJson(path.join(dir, `${dayKey}.json`), data);
  // Invalidate the dayKey cache entry so the next loadSummaries reads the freshly
  // written content instead of returning the previous (now-stale) cached array.
  _summaryContentCache.delete(dayKey);
}

async function loadDiary(dayKey) {
  const p = path.join(C.DIARY_DIR, `${dayKey}.json`);
  // [dir-encrypt] 读取走 DIRENC 透明解密：enabled+unlocked 解密返回；enabled+locked 返回 null（只读）；
  // 未启用原样读；缺失/损坏一律回退 null，绝不 throw（容错铁律）。
  try {
    const r = await DIRENC.readJson(p);
    const d = r.value;
    if (d && d.date) return d;
    return null;
  } catch (err) { console.error('[loadDiary] error reading', p, err); return null; }
}

async function getDiaryDates() {
  try {
    const files = await fsp.readdir(C.DIARY_DIR);
    return files.filter(f => f.endsWith('.json')).map(f => f.replace('.json', '')).sort();
  } catch (err) { console.error('[getDiaryDates] error reading diary dir', err); return []; }
}

// Clear the mtime-keyed summary-content cache (module-private Map). summary.js
// invalidatePendingCache 调它清跨数据根的旧内容（_summaryContentCache 仅按 dayKey
// 键控，不清会在 mtime 相同时服务旧数据根的 stale 内容）。
function clearSummaryContentCache() { _summaryContentCache.clear(); }

module.exports = { lockedLoad, withDayKeyLock, deepFreeze, loadSummaries, summariesState, saveSummaries, loadDiary, getDiaryDates, clearSummaryContentCache };
