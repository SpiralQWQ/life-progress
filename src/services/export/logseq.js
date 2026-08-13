// services/export/logseq.js — Logseq 日记页导出（H组）
// 轮3重构：从 services/export.js 拆出（依赖 core + manual-notes）
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const C = require('../../config');
const S = require('../summary');
const { _atomicWriteText, _atomicWriteJson, _sanitizeError } = require('../helpers');
const core = require('./core');
const { maskSensitive, _loadDayLog, _fallbackLog, _applyLogMask, _loadManualNotes,
        _fmtDuration, _catBreakdownText, _tagsHash, _strBytes, _exportsDir, _rangeKeys,
        _loadDayLogMasked, _jsonBytes, _rangeInfo } = core;
const { _noteStart, _noteEnd, _noteTitle, _noteContent, _noteRemark } = require('./manual-notes');

function _logseqFileName(dayKey) {
  return String(dayKey || '').replace(/-/g, '_') + '.md';
}

function _secCategory(sec) {
  const bullets = Array.isArray(sec && sec.bullets) ? sec.bullets : [];
  for (let i = 0; i < bullets.length; i++) {
    const c = bullets[i] && bullets[i].category;
    if (typeof c === 'string' && c) return c;
  }
  return '';
}

function _logseqOcrLines(ocr) {
  if (!Array.isArray(ocr)) return [];
  const seen = {};
  const out = [];
  for (let i = 0; i < ocr.length; i++) {
    let s = String(ocr[i] || '').trim();
    if (!s) continue;
    if (s.length > 200) s = s.substring(0, 200) + '…';
    if (seen[s]) continue;
    seen[s] = true;
    out.push(s);
    if (out.length >= 3) break;
  }
  return out;
}

function _renderLogseqDay(log, dayKey, diary, manualNotes) {
  const lines = [];
  // 标题块：日期 + #tag（Logseq 行内标签即识别，且对日记页自动关联该天）
  lines.push('- ' + dayKey + ' #screenshot-analyzer');
  lines.push('  - **概要**');
  const ov = (log && log.overview) || {};
  const statLine = '活跃时长 ' + _fmtDuration(ov.activeMinutes) + ' · 截图 ' + (ov.screenshotCount || 0) + ' 张 · 项目 ' + (ov.projectCount || 0) + ' 个' + (_catBreakdownText(ov.categoryBreakdown) === '无' ? '' : ' · 分类占比：' + _catBreakdownText(ov.categoryBreakdown));
  lines.push('  - ' + statLine);
  const asum = maskSensitive(ov.autoSummary);
  if (asum) { lines.push('  - **小结**'); lines.push('  - ' + asum.replace(/\r?\n/g, '\n    ')); }
  const oNote = maskSensitive(ov.userNotes);
  if (oNote) { lines.push('  - **概览备注**'); lines.push('  - ' + oNote.replace(/\r?\n/g, '\n    ')); }
  // 日记概要（可选并入：summary + todos + highlights）
  if (diary && typeof diary === 'object' && !Array.isArray(diary)) {
    if (typeof diary.summary === 'string' && diary.summary.trim()) {
      lines.push('  - **日记**');
      lines.push('  - ' + maskSensitive(diary.summary.trim()).replace(/\r?\n/g, '\n    '));
    }
    if (Array.isArray(diary.todos) && diary.todos.length) {
      lines.push('  - **待办**');
      for (let ti = 0; ti < diary.todos.length; ti++) {
        lines.push('  - - ' + String(maskSensitive(diary.todos[ti]) || '').replace(/\r?\n/g, '\n      '));
      }
    }
    if (Array.isArray(diary.highlights) && diary.highlights.length) {
      lines.push('  - **高光**');
      for (let hi = 0; hi < diary.highlights.length; hi++) {
        lines.push('  - - ' + String(maskSensitive(diary.highlights[hi]) || '').replace(/\r?\n/g, '\n      '));
      }
    }
  }
  lines.push('  - **时间线**');
  const sections = Array.isArray(log && log.sections) ? log.sections : [];
  if (!sections.length) { lines.push('  - （无详细段落数据）'); }
  for (let si = 0; si < sections.length; si++) {
    const sec = sections[si];
    if (!sec || typeof sec !== 'object') continue;
    lines.push('  - 🕐 **' + (sec.start || '??:??') + '–' + (sec.end || '??:??') + '** · ' + (sec.dominantProject || '未知') + ' · ' + (sec.dominantCategory || _secCategory(sec) || '未知') + _tagsHash(sec.tags));
    const secAsum = maskSensitive(sec.autoSummary);
    if (secAsum) lines.push('    - ' + secAsum.replace(/\r?\n/g, '\n      '));
    const secNote = maskSensitive(sec.userNotes);
    if (secNote) lines.push('    - 备注：' + secNote.replace(/\r?\n/g, '\n      '));
    const bullets = Array.isArray(sec.bullets) ? sec.bullets : [];
    for (let bi = 0; bi < bullets.length; bi++) {
      const b = bullets[bi];
      if (!b || typeof b !== 'object') continue;
      const desc = String(maskSensitive(b.description) || '');
      lines.push('    - **' + (b.start || '') + '–' + (b.end || '') + '** ' + desc);
      const sw = maskSensitive((Array.isArray(b.software) ? b.software : []).filter(Boolean).join('、'));
      if (sw) lines.push('      - 软件：' + sw);
      lines.push('      - 截图：' + (b.screenshotCount || 0) + ' 张' + _tagsHash(b.tags));
      const bNote = maskSensitive(b.userNotes);
      if (bNote) lines.push('      - 备注：' + bNote.replace(/\r?\n/g, '\n        '));
      const ocrLines = _logseqOcrLines((Array.isArray(b.ocrText) ? b.ocrText : []).map(function (x) { return maskSensitive(x); }));
      for (let oi = 0; oi < ocrLines.length; oi++) {
        lines.push('      - OCR：' + ocrLines[oi].replace(/\r?\n/g, '\n        '));
      }
    }
  }
  // 手动补记（services/manual.js，缺失时 manualNotes=[] 自动跳过）
  if (Array.isArray(manualNotes) && manualNotes.length) {
    lines.push('  - **手动补记**');
    for (let mi = 0; mi < manualNotes.length; mi++) {
      const n = manualNotes[mi];
      if (!n || typeof n !== 'object') continue;
      lines.push('  - 🕐 **' + (_noteStart(n) || '??:??') + '–' + (_noteEnd(n) || '??:??') + '** ' + _noteTitle(n));
      const content = _noteContent(n);
      if (content) lines.push('    - ' + content.replace(/\r?\n/g, '\n      '));
      else lines.push('    - （无内容）');
      const remark = _noteRemark(n);
      if (remark) lines.push('    - 备注：' + remark.replace(/\r?\n/g, '\n      '));
    }
  }
  return lines.join('\n');
}

async function _writeLogseqDay(dayKey, journalsDir) {
  const dk = String(dayKey || '').replace(/\s/g, '');
  let log = null;
  try { log = await _loadDayLogMasked(dk); } catch (e) { log = null; }
  let diary = null;
  try { diary = await S.loadDiary(dk); } catch (e) { diary = null; }
  let manualNotes = [];
  try { manualNotes = await _loadManualNotes(dk); } catch (e) { manualNotes = []; }
  const content = log
    ? _renderLogseqDay(log, dk, diary, manualNotes)
    : ('- ' + dk + ' #screenshot-analyzer\n  - （当日无任何数据：无截图小结、无日记、无详细日志）');
  const rel = 'journals/' + _logseqFileName(dk);
  try {
    await fsp.mkdir(journalsDir, { recursive: true });
    await _atomicWriteText(path.join(journalsDir, _logseqFileName(dk)), content);
  } catch (e) {
    console.warn('[export] logseq write failed for', dk, _sanitizeError(e && e.message));
    return null;
  }
  return { relative: rel, size: _strBytes(content) };
}

async function exportToLogseq(dayKey) {
  const dk = String(dayKey || '').replace(/\s/g, '');
  const rootDir = path.join(_exportsDir(), 'logseq_' + dk);
  const files = [];
  const file = await _writeLogseqDay(dk, path.join(rootDir, 'journals'));
  if (file) files.push(file);
  const manifest = { format: 'logseq', date: dk, generatedAt: Date.now(), files: files.map(function (f) { return f.relative; }) };
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });
  return { rootDir: rootDir, files: files };
}

async function exportRangeToLogseq(fromDay, toDay) {
  let from = String(fromDay || '').replace(/\s/g, '');
  let to = String(toDay || '').replace(/\s/g, '');
  // 区间归一：from>to 时先对调本地 from/to，使目录名/README 表头/manifest 与 _rangeInfo
  // 实际聚合的升序区间一致（_rangeInfo 内部对调仅作用于其局部变量，不影响本函数的命名）。
  if (String(from) > String(to)) { const t = from; from = to; to = t; }
  // 跨度 > MAX_RANGE_DAYS 时 _rangeInfo 截断为最近 366 天且 truncated=true —— 直接硬性拒绝，
  // 绝不静默丢最旧日记页（目录仍按完整 <from>_<to> 命名会被误认为全量导出）。
  const rangeInfo = _rangeInfo(from, to);
  if (rangeInfo.truncated) return { ok: false, reason: 'range_too_large', maxDays: MAX_RANGE_DAYS };
  const rootDir = path.join(_exportsDir(), 'logseq_' + from + '_' + to);
  const files = [];
  const dayKeys = rangeInfo.keys;
  let okCount = 0;
  for (let i = 0; i < dayKeys.length; i++) {
    try {
      const file = await _writeLogseqDay(dayKeys[i], path.join(rootDir, 'journals'));
      if (file) { files.push(file); okCount++; }
    } catch (e) { console.warn('[exportRangeToLogseq] day failed for', dayKeys[i], _sanitizeError(e && e.message)); }
  }
  // README.md 使用说明（放入 Logseq 图谱即可检索，与 journals/ 同目录）
  const readme = [
    '# Logseq 导出 ' + from + ' ~ ' + to,
    '',
    '- 共导出 ' + okCount + '/' + dayKeys.length + ' 个日记页，位于 `journals/`。',
    '- 将 `journals/` 目录整体拷入 Logseq 图谱根目录（或把其中 .md 拷入图谱 `journals/`），即可在 Logseq 中按日期检索。',
    '- 页面命名为 Logseq 日记格式 `YYYY_MM_DD.md`，标题块已带 `#screenshot-analyzer` 标签。',
    '- 由 LifeProgress 生成 · ' + new Date().toLocaleString()
  ].join('\n');
  await _atomicWriteText(path.join(rootDir, 'README.md'), readme);
  files.push({ relative: 'README.md', size: _strBytes(readme) });
  const manifest = { format: 'logseq', from: from, to: to, generatedAt: Date.now(), dayCount: dayKeys.length, exportedDays: okCount, files: files.map(function (f) { return f.relative; }) };
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });
  return { rootDir: rootDir, files: files };
}

module.exports = { exportToLogseq, exportRangeToLogseq };
