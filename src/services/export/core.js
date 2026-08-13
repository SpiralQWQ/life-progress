// services/export/core.js — 导出核心：数据加载 + 敏感遮蔽 + 通用格式化工具（最底层，无内部文件依赖）
// 轮3重构：从 services/export.js 拆出（A组 数据/遮蔽 + B组 格式化工具）；被 manual-notes/renderers/packages/json-export/snapshot/logseq 单向引用
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const C = require('../../config');
const S = require('../summary');
const { _sanitizeError, rangeDayKeys } = require('../helpers');
const { zeroPad2, parseBlockKey } = require('../date-utils-shared');
const PRIV = require('../privacy'); // P2 隐私排除列表执行层

// ── customize（并行 Agent 新建）：缺失/损坏时降级，不阻断模块加载 ──
let customize = null;
try { customize = require('../customize'); } catch (e) { customize = null; }

// ── manual（并行 Agent 新建，手动补记）：缺失/损坏时降级，不阻断模块加载 ──
let manual = null;
try { manual = require('../manual'); } catch (e) { manual = null; }

// 轮3重构：customize/manual 以引用形式导出，供 packages 等复用同一实例（避免重复降级加载）
const _customizeRef = { get customize() { return customize; }, get manual() { return manual; } };

const MAX_RANGE_DAYS = 366; // 区间导出/快照上限天数（原 export.js 模块级常量，随 core 搬入）

function maskSensitive(text) {
  if (C.privacyMaskExport === false) return text;
  if (text === null || text === undefined) return text;
  if (typeof text !== 'string') return text;
  try { return PRIV.maskText(text); } catch (e) { /* 回退 */ }
  try { return _sanitizeError(text); } catch (e) { return text; }
}

async function _applyLogMask(log) {
  if (!log || typeof log !== 'object') return log;
  if (customize && typeof customize.applyToLog === 'function') {
    try {
      const out = await customize.applyToLog(log);
      if (out && typeof out === 'object' && !Array.isArray(out)) return out;
    } catch (e) { /* 回退原对象 */ }
  }
  return log;
}

function _maskExportFields(v) {
  if (typeof v === 'string') return maskSensitive(v);
  if (Array.isArray(v)) {
    const out = [];
    for (let i = 0; i < v.length; i++) out.push(_maskExportFields(v[i]));
    return out;
  }
  if (v && typeof v === 'object') {
    const out = {};
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === 'date' || k === 'block' || k === 'timeRange' || k === 'project' ||
          k === 'category' || k === 'recordCount' || k === 'summarizedAt' ||
          k === 'ok' || k === 'error') {
        out[k] = v[k];
      } else {
        out[k] = _maskExportFields(v[k]);
      }
    }
    return out;
  }
  return v;
}

function _restoreRaw(opts) {
  if (opts && opts.rawForRestore === true) return true;
  return C.rawRestoreExport === true;
}

async function _loadManualNotes(dayKey) {
  if (!manual || typeof manual.listManualNotes !== 'function') return [];
  try {
    const notes = await manual.listManualNotes(dayKey);
    return Array.isArray(notes) ? notes : [];
  } catch (e) {
    console.warn('[export] listManualNotes failed for', dayKey, _sanitizeError(e && e.message));
    return [];
  }
}

function _exportsDir() { return path.join(C.LOG_DETAIL_DIR, '..', 'exports'); }

function _exportRootFor(dayKey) { return path.join(_exportsDir(), dayKey); }

async function _loadDayLog(dayKey) {
  const DIRENC = require('../dir-encrypt'); // 目录级可选 AES-GCM 加密（P3）：日志详情读取透明解密
  try {
    const p = path.join(C.LOG_DETAIL_DIR, dayKey + '.json');
    const r = await DIRENC.readJson(p);
    const d = r.value;
    if (d && typeof d === 'object' && d.date) return d;
    return null;
  } catch (e) { return null; }
}

function _strBytes(s) { return Buffer.byteLength(String(s == null ? '' : s), 'utf-8'); }

function _jsonBytes(o) { return Buffer.byteLength(JSON.stringify(o), 'utf-8'); }

function _fmtDuration(minutes) {
  const m = Number(minutes) || 0;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h > 0) return h + '小时' + (r ? r + '分钟' : '');
  return m + '分钟';
}

function _distText(map, unit) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return '无';
  const entries = Object.keys(map)
    .map(function (k) { return { name: k, count: Number(map[k]) || 0 }; })
    .filter(function (e) { return e.count > 0; });
  if (!entries.length) return '无';
  const total = entries.reduce(function (a, e) { return a + e.count; }, 0);
  return entries.sort(function (a, b) { return b.count - a.count; })
    .map(function (e) { return maskSensitive(e.name) + ' ' + e.count + (unit || '次') + '(' + Math.round(e.count / total * 100) + '%)'; })
    .join('、');
}

function _catBreakdownText(cb) { return _distText(cb, '次'); }

function _tagsHash(tags) {
  if (!Array.isArray(tags)) return '';
  var t = [];
  for (var i = 0; i < tags.length; i++) {
    var v = tags[i];
    if (typeof v === 'string' && v.trim()) t.push(v.trim());
  }
  if (!t.length) return '';
  return ' #' + t.join(' #');
}

function _tagsLabel(tags) {
  var h = _tagsHash(tags);
  return h ? ('**标签**：' + h.substring(1)) : '';
}

function _tagsHtml(tags) {
  if (!Array.isArray(tags)) return '';
  var chips = [];
  for (var i = 0; i < tags.length; i++) {
    var v = tags[i];
    if (typeof v === 'string' && v.trim()) chips.push('<span class="tag-chip">' + _htmlEscape('#' + v.trim()) + '</span>');
  }
  return chips.length ? chips.join(' ') : '';
}

function _blockStartHm(block) {
  const p = parseBlockKey(String(block || ''));
  if (!p) return '';
  return p.hh + ':' + p.mm;
}

function _blockEndHm(block) {
  const p = parseBlockKey(String(block || ''));
  if (!p) return '';
  // 块长取 C.BLOCK_MINUTES（config.js 单一真源）；用总分钟数计算并取模 1440，跨午夜（>23 时）滚到次日真实时刻（如 23:55→00:05），避免丢失分钟数
  const totalMin = (Number(p.hh) * 60 + Number(p.mm) + C.BLOCK_MINUTES) % 1440;
  const hh = Math.floor(totalMin / 60) % 24;
  return zeroPad2(hh) + ':' + zeroPad2(totalMin % 60);
}

function _hmToMin(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function _hmGapMinutes(endHm, startHm) {
  const e = _hmToMin(endHm), s = _hmToMin(startHm);
  if (e === null || s === null) return 0;
  if (s < e) return 24 * 60; // 跨天
  return s - e;
}

function _rangeInfo(fromDay, toDay) {
  if (String(fromDay) > String(toDay)) { const t = fromDay; fromDay = toDay; toDay = t; }
  const keys = rangeDayKeys(String(fromDay), String(toDay));
  if (keys && keys.length > MAX_RANGE_DAYS) {
    return { keys: keys.slice(Math.max(0, keys.length - MAX_RANGE_DAYS)), truncated: true };
  }
  return { keys: keys, truncated: false };
}

function _rangeKeys(fromDay, toDay) {
  return _rangeInfo(fromDay, toDay).keys;
}

function _htmlEscape(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function _fallbackLog(dayKey) {
  try {
    const summs = await S.loadSummaries(dayKey);
    if (!Array.isArray(summs) || !summs.length) return null;
    const bullets = [];
    for (let i = 0; i < summs.length; i++) {
      const s = summs[i];
      if (!s || typeof s.block !== 'string') continue;
      const ocr = [];
      try {
        const rec = await S.collectBlockRecords(s.block);
        if (rec && Array.isArray(rec.records)) {
          for (let r = 0; r < rec.records.length; r++) {
            const rr = rec.records[r];
            if (rr && typeof rr.activity === 'string' && rr.activity.trim()) ocr.push(rr.activity);
          }
        }
      } catch (e) { /* 跳过 OCR */ }
      bullets.push({
        start: _blockStartHm(s.block),
        end: _blockEndHm(s.block),
        project: s.project || '未知',
        category: s.category || '未知',
        description: typeof s.description === 'string' ? s.description : '',
        ocrText: ocr,
        software: Array.isArray(s.software) ? s.software : [],
        screenshotCount: Number(s.recordCount) || 0,
        totalMinutes: C.BLOCK_MINUTES,
        userNotes: ''
      });
    }
    if (!bullets.length) return null;
    const overview = {
      activeMinutes: bullets.reduce(function (a, b) { return a + (b.totalMinutes || 0); }, 0),
      screenshotCount: bullets.reduce(function (a, b) { return a + (b.screenshotCount || 0); }, 0),
      projectCount: (function () { const set = {}; let n = 0; for (let i = 0; i < bullets.length; i++) { const p = bullets[i].project; if (!set[p]) { set[p] = true; n++; } } return n; })(),
      categoryBreakdown: (function () { const m = {}; for (let i = 0; i < bullets.length; i++) { const c = bullets[i].category || '未知'; m[c] = (m[c] || 0) + 1; } return m; })(),
      autoSummary: '',
      userNotes: ''
    };
    try {
      const diary = await S.loadDiary(dayKey);
      if (diary && typeof diary.summary === 'string') overview.autoSummary = diary.summary;
    } catch (e) { /* 忽略 */ }
    return {
      date: dayKey,
      version: 1,
      overview: overview,
      sections: _groupSections(bullets),
      userNotes: '',
      generatedAt: Date.now(),
      updatedAt: Date.now(),
      blockCount: summs.length,
      _fallback: true
    };
  } catch (e) {
    console.warn('[export] fallback log failed for', dayKey, _sanitizeError(e && e.message));
    return null;
  }
}

async function _loadDayLogMasked(dayKey) {
  let log = await _loadDayLog(dayKey);
  if (!log) log = await _fallbackLog(dayKey);
  if (log) log = await _applyLogMask(log);
  // P2 隐私：进程名/窗口关键词命中的 bullet/段整条剔除（不进导出，恒生效）
  if (log) log = PRIV.filterLogExcluded(log);
  return log;
}

module.exports = Object.assign({ maskSensitive, _applyLogMask, _maskExportFields, _restoreRaw, _loadManualNotes, _exportsDir, _exportRootFor, _loadDayLog, _strBytes, _jsonBytes, _fmtDuration, _distText, _catBreakdownText, _tagsHash, _tagsLabel, _tagsHtml, _blockStartHm, _blockEndHm, _hmToMin, _hmGapMinutes, _rangeInfo, _rangeKeys, _htmlEscape, _fallbackLog, _loadDayLogMasked }, _customizeRef, { MAX_RANGE_DAYS });
