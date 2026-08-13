// services/export/snapshot.js — 多维统计快照（G组）
// 轮3重构：从 services/export.js 拆出（依赖 core + helpers + date-utils-shared + 延迟 analytics）
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { _atomicWriteText, _atomicWriteJson, _sanitizeError } = require('../helpers');
const { zeroPad2 } = require('../date-utils-shared');
const core = require('./core');
const { maskSensitive, _fmtDuration, _rangeInfo, _exportsDir, _jsonBytes, _strBytes, MAX_RANGE_DAYS } = core;

function _renderStatsSnapshotMd(from, to, groupBy, filters, agg) {
  var lines = [];
  lines.push('# 多维统计快照');
  lines.push('');
  lines.push('- 时间范围: ' + from + ' ~ ' + to);
  lines.push('- 分组维度: ' + groupBy);
  var f = (filters && typeof filters === 'object') ? filters : {};
  var fDesc = [];
  // PII 遮蔽：过滤关键词/项目/分类/标签可能含敏感词，渲染一律过 maskSensitive（与其余导出路径一致）。
  if (f.project) fDesc.push('项目=' + maskSensitive(String(f.project)));
  if (f.category) fDesc.push('分类=' + maskSensitive(String(f.category)));
  if (f.tag) fDesc.push('标签=' + maskSensitive(String(f.tag)));
  if (f.text) fDesc.push('关键词=' + maskSensitive(String(f.text)));
  lines.push('- 过滤条件: ' + (fDesc.length ? fDesc.join('；') : '无'));
  lines.push('');
  var totals = (agg && agg.totals) || {};
  var activeMin = Number(totals.activeMinutes) || 0;
  lines.push('## 合计');
  lines.push('');
  lines.push('- 活跃时长: ' + _fmtDuration(activeMin));
  lines.push('- 时段数: ' + (Number(totals.blockCount) || 0));
  lines.push('- 截图数: ' + (Number(totals.screenshotCount) || 0));
  lines.push('');
  var rows = (agg && Array.isArray(agg.rows)) ? agg.rows : [];
  if (rows.length) {
    lines.push('## 分组明细 (' + groupBy + ')');
    lines.push('');
    lines.push('| 维度 | 活跃时长 | 时段数 | 截图数 | 占比 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i] || {};
      // 行键为 project/category/tag 名称，过 maskSensitive 防敏感分组名泄露到快照文本。
      lines.push('| ' + maskSensitive(String(r.key || '')) + ' | ' + _fmtDuration(Number(r.activeMinutes) || 0) + ' | ' + (Number(r.blockCount) || 0) + ' | ' + (Number(r.screenshotCount) || 0) + ' | ' + (Number(r.pct) || 0) + '% |');
    }
    lines.push('');
  }
  lines.push('> 由 LifeProgress 多维统计生成');
  return lines.join('\n');
}

async function exportStatsSnapshot(opts) {
  opts = opts || {};
  // 范围校验：from/to 缺失或非 yyyy-MM-dd 时回退最近 30 天默认区间（+ from>to 对调），
  // 避免静默产出 dayCount 0 的空 stats 快照（无数据、无 ok:false 原因误导消费方）。
  var from = (typeof opts.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.from)) ? opts.from : '';
  var to = (typeof opts.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.to)) ? opts.to : '';
  var _now = new Date();
  var _fmtDay = function (d) { return d.getFullYear() + '-' + zeroPad2(d.getMonth() + 1) + '-' + zeroPad2(d.getDate()); };
  if (!to) to = _fmtDay(_now);
  if (!from) { var _d30 = new Date(_now); _d30.setDate(_d30.getDate() - 29); from = _fmtDay(_d30); }
  if (String(from) > String(to)) { var _t = from; from = to; to = _t; }
  var groupBy = (typeof opts.groupBy === 'string') ? opts.groupBy : 'day';
  var filters = (opts.filters && typeof opts.filters === 'object' && !Array.isArray(opts.filters)) ? opts.filters : {};
  // 过滤条件 PII 遮蔽副本：原始 filters 仅供 aggregateBy 聚合；落盘 stats.json/manifest
  // 用 filtersMasked，使敏感搜索词/标签不随快照泄露（与其余导出路径一致）。
  var filtersMasked = {};
  try {
    for (var fk in filters) {
      if (Object.prototype.hasOwnProperty.call(filters, fk)) {
        filtersMasked[fk] = (typeof filters[fk] === 'string') ? maskSensitive(filters[fk]) : filters[fk];
      }
    }
  } catch (e) { filtersMasked = filters; }
  var viewName = (typeof opts.viewName === 'string') ? opts.viewName : '';
  var ts = Date.now();
  // _rangeInfo 返回 {keys, truncated}：跨度 > MAX_RANGE_DAYS 时 keys 截断为最近 366 天且
  // truncated=true —— 直接硬性拒绝导出（避免快照在完整区间名下静默丢最旧数据），须缩小区间分批导出。
  var rangeInfo = _rangeInfo(from, to);
  if (rangeInfo.truncated) return { ok: false, reason: 'range_too_large', maxDays: MAX_RANGE_DAYS };
  var rootDir = path.join(_exportsDir(), 'stats-snapshot_' + ts);
  await fsp.mkdir(rootDir, { recursive: true });
  var files = [];
  var dayKeys = rangeInfo.keys;
  var analytics = null;
  try { analytics = require('../analytics'); } catch (e) { analytics = null; }
  var agg = null;
  if (analytics && typeof analytics.aggregateBy === 'function') {
    try { agg = await analytics.aggregateBy(dayKeys, groupBy, filters); } catch (e) { console.warn('[export] stats snapshot agg failed', _sanitizeError(e && e.message)); agg = null; }
  }
  var payload = (agg && typeof agg === 'object' && !Array.isArray(agg)) ? agg : { ok: false, groupBy: groupBy, from: from, to: to, dayKeys: dayKeys, totals: { activeMinutes: 0, blockCount: 0, recordCount: 0, screenshotCount: 0, dayCount: 0 }, statsTotals: {}, days: [], rows: [], filtered: false, generatedAt: ts };
  // 浅拷贝覆写 filters，避免改动 aggregateBy 节流缓存的聚合对象。
  payload = Object.assign({}, payload, { filters: filtersMasked, truncated: rangeInfo.truncated });
  // PII 遮蔽 rows 分组键：agg 为节流缓存共享引用，直接改 row.key 会污染缓存 —— 逐行浅拷贝
  // 后对 key 打码（与 summary.md 行键打码一致），stats.json 不泄露敏感分组名（项目/分类/标签）。
  if (Array.isArray(payload.rows)) {
    var _maskedRows = [];
    for (var _rI = 0; _rI < payload.rows.length; _rI++) {
      var _r0 = payload.rows[_rI];
      if (_r0 && typeof _r0 === 'object') _maskedRows.push(Object.assign({}, _r0, { key: maskSensitive(String(_r0.key || '')) }));
      else _maskedRows.push(_r0);
    }
    payload = Object.assign({}, payload, { rows: _maskedRows });
  }
  await _atomicWriteJson(path.join(rootDir, 'stats.json'), payload);
  files.push({ relative: 'stats.json', size: _jsonBytes(payload) });
  var sumMd = _renderStatsSnapshotMd(from, to, groupBy, filtersMasked, payload);
  await _atomicWriteText(path.join(rootDir, 'summary.md'), sumMd);
  files.push({ relative: 'summary.md', size: _strBytes(sumMd) });
  var dayCount = Array.isArray(payload.dayKeys) ? payload.dayKeys.length : 0;
  var manifest = {
    type: 'stats-snapshot',
    version: 1,
    generatedAt: ts,
    from: from,
    to: to,
    groupBy: groupBy,
    filters: filtersMasked,
    viewName: viewName,
    dayCount: dayCount,
    totalMinutes: (payload.totals && Number(payload.totals.activeMinutes)) || 0,
    truncated: rangeInfo.truncated,
    files: files.map(function (f) { return f.relative; })
  };
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });
  return { rootDir: rootDir, files: files, truncated: rangeInfo.truncated };
}

module.exports = { exportStatsSnapshot };
