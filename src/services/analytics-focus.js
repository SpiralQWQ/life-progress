// services/analytics-focus.js — 专注/时段辅助（轮5重构：从 analytics.js 拆出）
// 依赖：config + helpers + date-utils（最底层，无 analytics 依赖）；被 analytics.js 核心单向引用
const C = require('../config');
const { zeroPad2 } = require('./helpers');
const { blockToMs } = require('./date-utils-shared');

const _BLOCK_MINUTES_MS = C.BLOCK_MINUTES * 60000;   // 10 分钟块的毫秒数
const _FOCUS_GAP_MIN = C.SECTION_GAP_IDLE_MINUTES;    // 连续焦点断流阈值（分钟），引用 config.js 单一真源

function _blockStartMs(block) {
  return blockToMs(block);
}

function _blockMinutes(b) {
  if (b && typeof b.minutes === 'number' && b.minutes > 0) return b.minutes;
  return C.BLOCK_MINUTES;
}

function _fmtHm(ms) {
  if (typeof ms !== 'number' || isNaN(ms)) return '';
  var d = new Date(ms);
  return zeroPad2(d.getHours()) + ':' + zeroPad2(d.getMinutes());
}

function _hmMinOfDay(hm) {
  if (typeof hm !== 'string') return NaN;
  var m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) return NaN;
  var h = parseInt(m[1], 10), mm = parseInt(m[2], 10);
  if (h < 0 || h > 23 || mm < 0 || mm > 59) return NaN;
  return h * 60 + mm;
}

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

module.exports = { _blockStartMs, _blockMinutes, _fmtHm, _hmMinOfDay, _longestFocusFromBlocks, _longestFocusFromBullets, _sectionCategory };
