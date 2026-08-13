// services/export/renderers.js — 格式渲染器（D组：Markdown / 纯文本 / 自包含 HTML）
// 轮3重构：从 services/export.js 拆出（依赖 core + manual-notes，单向无循环）
const C = require('../../config');
const PRIV = require('../privacy');
const { buildSections } = require('../sections'); // 日志分段单一真源
const core = require('./core');
const { maskSensitive, _applyLogMask, _loadDayLog, _fallbackLog, _loadManualNotes,
        _fmtDuration, _distText, _catBreakdownText, _tagsHash, _tagsLabel, _tagsHtml,
        _htmlEscape, _blockStartHm, _blockEndHm, _hmToMin, _hmGapMinutes, _loadDayLogMasked } = core;
const { _manualNotesMd, _manualNotesText, _manualNotesHtml } = require('./manual-notes');

const _HTML_CSS = [
  '* { box-sizing: border-box; }',
  'body { font-family: "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif; margin: 0; padding: 24px; color: #1f2328; background: #fff; line-height: 1.6; }',
  'h1 { font-size: 24px; margin: 0 0 4px; border-bottom: 2px solid #0969da; padding-bottom: 8px; }',
  '.meta { color: #57606a; font-size: 13px; margin: 0 0 16px; }',
  'header { margin-bottom: 16px; }',
  '.stats { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; }',
  '.stat { flex: 1; min-width: 140px; border: 1px solid #d0d7de; border-radius: 8px; padding: 12px; text-align: center; background: #f6f8fa; }',
  '.stat .k { display: block; font-size: 12px; color: #57606a; }',
  '.stat .v { display: block; font-size: 20px; font-weight: 700; margin-top: 4px; }',
  'section { margin-bottom: 24px; }',
  'h2 { font-size: 20px; border-left: 4px solid #0969da; padding-left: 8px; margin: 24px 0 12px; }',
  'h3 { font-size: 16px; margin: 0 0 6px; color: #0969da; }',
  '.section { border: 1px solid #d0d7de; border-radius: 8px; padding: 12px 14px; margin-bottom: 16px; background: #fcfdfe; }',
  '.secmeta, .bmeta { color: #57606a; font-size: 13px; margin: 4px 0; }',
  '.bullet { border-left: 3px solid #d0d7de; padding: 6px 10px; margin: 8px 0; background: #fff; }',
  '.desc { margin: 6px 0; white-space: pre-wrap; word-break: break-word; }',
  '.note { margin: 6px 0; color: #7d4e00; background: #fff8c5; padding: 4px 8px; border-radius: 4px; }',
  '.ocr { margin: 6px 0; background: #f6f8fa; border: 1px solid #d8dee4; border-radius: 6px; padding: 8px; }',
  '.ocr-head { font-size: 12px; color: #57606a; font-weight: 700; margin-bottom: 4px; }',
  '.ocr-line { font-family: Consolas, Menlo, monospace; font-size: 12px; padding: 2px 0; white-space: pre-wrap; word-break: break-word; }',
  '.muted { color: #8c959f; }',
  '.tag-chip { display: inline-block; background: #ddf4ff; color: #0969da; border: 1px solid #54aeff; border-radius: 10px; padding: 0 8px; margin: 0 4px 4px 0; font-size: 12px; line-height: 20px; }',
  '.tags-row { margin: 6px 0; }',
  'footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid #d0d7de; color: #8c959f; font-size: 12px; }',
  '@media print { body { padding: 12px; } .section { page-break-inside: avoid; } }'
]

function _groupSections(bullets) {
  return buildSections(bullets, {
    idleMinutes: C.SECTION_GAP_IDLE_MINUTES,
    gapMinutesFn: (prev, b) => _hmGapMinutes(prev.end, b.start)
  });
}

function _renderMarkdown(log, dayKey, withOverview, withDetail) {
  const ov = (log && log.overview) || {};
  const lines = [];
  lines.push('# ' + dayKey + ' 日志概览与详情');
  lines.push('');
  lines.push('**日期**：' + dayKey + (log && log._fallback ? '（基于原始小结构造，无详细日志页数据）' : ''));
  if (log && log.generatedAt) lines.push('**生成时间**：' + new Date(log.generatedAt).toLocaleString());
  if (log && log.updatedAt) lines.push('**更新时间**：' + new Date(log.updatedAt).toLocaleString());
  if (log && log.blockCount != null) lines.push('**汇总块数**：' + log.blockCount);
  // 天级标签
  const dayTagLine = _tagsLabel(log && log.tags);
  if (dayTagLine) lines.push(dayTagLine);
  lines.push('');

  if (withOverview) {
    lines.push('**总览统计**：活跃时长 ' + _fmtDuration(ov.activeMinutes) + ' · 截图 ' + (ov.screenshotCount || 0) + ' 张 · 项目 ' + (ov.projectCount || 0) + ' 个 · 分类占比：' + _catBreakdownText(ov.categoryBreakdown));
    lines.push('');
    lines.push('## 概览');
    lines.push('');
    const asum = maskSensitive(ov.autoSummary);
    lines.push(asum ? asum : '（无自动概览）');
    lines.push('');
    const oNote = maskSensitive(ov.userNotes);
    if (oNote) { lines.push('**概览备注**：'); lines.push(oNote); lines.push(''); }
  }

  if (withDetail) {
    lines.push('## 详情');
    lines.push('');
    const sections = Array.isArray(log && log.sections) ? log.sections : [];
    if (!sections.length) { lines.push('（无详细段落数据）'); lines.push(''); }
    for (let si = 0; si < sections.length; si++) {
      const sec = sections[si];
      if (!sec || typeof sec !== 'object') continue;
      lines.push('### ' + (sec.title || ('第' + (si + 1) + '段')) + '  [' + (sec.start || '') + '–' + (sec.end || '') + '] · 主导项目：' + (sec.dominantProject || '未知') + ' · 时长：' + _fmtDuration(sec.totalMinutes) + ' · 截图：' + (sec.screenshotCount || 0) + ' 张' + _tagsHash(sec.tags));
      lines.push('');
      const secAsum = maskSensitive(sec.autoSummary);
      if (secAsum) { lines.push(secAsum); lines.push(''); }
      const secNote = maskSensitive(sec.userNotes);
      if (secNote) { lines.push('**段落备注**：'); lines.push(secNote); lines.push(''); }
      const bullets = Array.isArray(sec.bullets) ? sec.bullets : [];
      for (let bi = 0; bi < bullets.length; bi++) {
        const b = bullets[bi];
        if (!b || typeof b !== 'object') continue;
        const sw = maskSensitive((Array.isArray(b.software) ? b.software : []).filter(Boolean).join('、'));
        lines.push('- **' + (b.start || '') + '–' + (b.end || '') + '** [' + (b.project || '未知') + '] [' + (b.category || '未知') + ']' + (sw ? ' 软件：' + sw : '') + ' · 截图：' + (b.screenshotCount || 0) + ' 张' + _tagsHash(b.tags));
        const desc = String(maskSensitive(b.description) || '');
        if (desc) lines.push('  - 描述：' + desc.replace(/\r?\n/g, '\n    '));
        else lines.push('  - 描述：（无）');
        const bNote = maskSensitive(b.userNotes);
        if (bNote) lines.push('  - 备注：' + bNote);
        const ocr = Array.isArray(b.ocrText) ? b.ocrText : [];
        if (ocr.length) {
          lines.push('  - OCR 原文：');
          for (let oi = 0; oi < ocr.length; oi++) {
            const ol = String(maskSensitive(ocr[oi]));
            lines.push('    > ' + ol.replace(/\r?\n/g, '\n    > '));
          }
        } else {
          lines.push('  - OCR 原文：（无）');
        }
        lines.push('');
      }
    }
  }
  return lines.join('\n');
}

function _renderDayText(log, dayKey) {
  const ov = (log && log.overview) || {};
  const out = [];
  out.push(dayKey + ' 日志（纯文本简化版）');
  out.push('================================');
  out.push('');
  out.push('总览：活跃时长 ' + _fmtDuration(ov.activeMinutes) + '，截图 ' + (ov.screenshotCount || 0) + ' 张，项目 ' + (ov.projectCount || 0) + ' 个');
  out.push('分类占比：' + _catBreakdownText(ov.categoryBreakdown));
  const asum = maskSensitive(ov.autoSummary);
  if (asum) out.push('概览：' + asum);
  const dTagText = _tagsHash(log && log.tags);
  if (dTagText) out.push('标签：' + dTagText.substring(1));
  out.push('');
  const sections = Array.isArray(log && log.sections) ? log.sections : [];
  for (let si = 0; si < sections.length; si++) {
    const sec = sections[si];
    if (!sec) continue;
    out.push('【' + (sec.title || ('第' + (si + 1) + '段')) + '】 ' + (sec.start || '') + '-' + (sec.end || '') + ' 主导：' + (sec.dominantProject || '') + ' 时长：' + _fmtDuration(sec.totalMinutes) + ' 截图：' + (sec.screenshotCount || 0) + _tagsHash(sec.tags));
    const secAsum = maskSensitive(sec.autoSummary);
    if (secAsum) out.push('  ' + secAsum);
    const secNote = maskSensitive(sec.userNotes);
    if (secNote) out.push('  备注：' + secNote);
    const bullets = Array.isArray(sec.bullets) ? sec.bullets : [];
    for (let bi = 0; bi < bullets.length; bi++) {
      const b = bullets[bi];
      if (!b) continue;
      const sw = maskSensitive((Array.isArray(b.software) ? b.software : []).filter(Boolean).join('、'));
      out.push('  - ' + (b.start || '') + '-' + (b.end || '') + ' [' + (b.project || '') + '][' + (b.category || '') + ']' + (sw ? ' 软件：' + sw : '') + ' 截图：' + (b.screenshotCount || 0) + _tagsHash(b.tags));
      const desc = String(maskSensitive(b.description) || '');
      if (desc) out.push('    描述：' + desc);
      const bNote = maskSensitive(b.userNotes);
      if (bNote) out.push('    备注：' + bNote);
      const ocr = Array.isArray(b.ocrText) ? b.ocrText : [];
      if (ocr.length) {
        out.push('    OCR：');
        for (let oi = 0; oi < ocr.length; oi++) out.push('      ' + String(maskSensitive(ocr[oi])));
      }
    }
  }
  return out.join('\n');
}

function _renderDayHTML(log, dayKey, manualHtml) {
  const ov = (log && log.overview) || {};
  const h = [];
  h.push('<!DOCTYPE html>');
  h.push('<html lang="zh-CN">');
  h.push('<head>');
  h.push('<meta charset="utf-8">');
  h.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  h.push('<title>' + _htmlEscape(dayKey + ' 日志导出') + '</title>');
  h.push('<style>' + _HTML_CSS + '</style>');
  h.push('</head>');
  h.push('<body>');
  h.push('<header>');
  h.push('<h1>' + _htmlEscape(dayKey + ' 日志概览与详情') + '</h1>');
  h.push('<p class="meta">日期：' + _htmlEscape(dayKey) + (log && log.generatedAt ? ' · 生成时间：' + _htmlEscape(new Date(log.generatedAt).toLocaleString()) : '') + (log && log._fallback ? ' ·（基于原始小结构造）' : '') + '</p>');
  h.push('</header>');
  h.push('<section class="stats">');
  h.push('<div class="stat"><span class="k">活跃时长</span><span class="v">' + _htmlEscape(_fmtDuration(ov.activeMinutes)) + '</span></div>');
  h.push('<div class="stat"><span class="k">截图</span><span class="v">' + _htmlEscape(String(ov.screenshotCount || 0)) + '</span></div>');
  h.push('<div class="stat"><span class="k">项目</span><span class="v">' + _htmlEscape(String(ov.projectCount || 0)) + '</span></div>');
  h.push('</section>');
  h.push('<section class="overview">');
  h.push('<h2>概览</h2>');
  h.push('<p class="summary">' + _htmlEscape(maskSensitive(ov.autoSummary) || '（无自动概览）') + '</p>');
  h.push('<p class="cat">分类占比：' + _htmlEscape(_catBreakdownText(ov.categoryBreakdown)) + '</p>');
  // 天级标签
  const dayTagHtml = _tagsHtml(log && log.tags);
  if (dayTagHtml) h.push('<p class="tags-row">' + dayTagHtml + '</p>');
  const oNote = maskSensitive(ov.userNotes);
  if (oNote) h.push('<p class="note"><b>概览备注：</b>' + _htmlEscape(oNote).replace(/\n/g, '<br>') + '</p>');
  h.push('</section>');
  h.push('<section class="detail">');
  h.push('<h2>详情</h2>');
  const sections = Array.isArray(log && log.sections) ? log.sections : [];
  if (!sections.length) h.push('<p>（无详细段落数据）</p>');
  for (let si = 0; si < sections.length; si++) {
    const sec = sections[si];
    if (!sec || typeof sec !== 'object') continue;
    h.push('<div class="section">');
    h.push('<h3>' + _htmlEscape(sec.title || ('第' + (si + 1) + '段')) + '</h3>');
    h.push('<p class="secmeta">时间：' + _htmlEscape((sec.start || '') + ' – ' + (sec.end || '')) + ' · 主导项目：' + _htmlEscape(sec.dominantProject || '未知') + ' · 时长：' + _htmlEscape(_fmtDuration(sec.totalMinutes)) + ' · 截图：' + _htmlEscape(String(sec.screenshotCount || 0)) + ' 张 ' + _tagsHtml(sec.tags) + '</p>');
    const secAsum = maskSensitive(sec.autoSummary);
    if (secAsum) h.push('<p class="secsum">' + _htmlEscape(secAsum) + '</p>');
    const secNote = maskSensitive(sec.userNotes);
    if (secNote) h.push('<p class="note"><b>段落备注：</b>' + _htmlEscape(secNote).replace(/\n/g, '<br>') + '</p>');
    const bullets = Array.isArray(sec.bullets) ? sec.bullets : [];
    for (let bi = 0; bi < bullets.length; bi++) {
      const b = bullets[bi];
      if (!b || typeof b !== 'object') continue;
      const sw = maskSensitive((Array.isArray(b.software) ? b.software : []).filter(Boolean).join('、'));
      h.push('<div class="bullet">');
      h.push('<p class="bmeta"><b>' + _htmlEscape((b.start || '') + ' – ' + (b.end || '')) + '</b> ' + _htmlEscape('[' + (b.project || '未知') + '][' + (b.category || '未知') + ']') + (sw ? ' 软件：' + _htmlEscape(sw) : '') + ' · 截图：' + _htmlEscape(String(b.screenshotCount || 0)) + ' 张 ' + _tagsHtml(b.tags) + '</p>');
      const desc = String(maskSensitive(b.description) || '');
      if (desc) h.push('<p class="desc">' + _htmlEscape(desc).replace(/\n/g, '<br>') + '</p>');
      else h.push('<p class="desc muted">（无描述）</p>');
      const bNote = maskSensitive(b.userNotes);
      if (bNote) h.push('<p class="note"><b>备注：</b>' + _htmlEscape(bNote).replace(/\n/g, '<br>') + '</p>');
      const ocr = Array.isArray(b.ocrText) ? b.ocrText : [];
      if (ocr.length) {
        h.push('<div class="ocr"><div class="ocr-head">OCR 原文</div>');
        for (let oi = 0; oi < ocr.length; oi++) h.push('<div class="ocr-line">' + _htmlEscape(String(maskSensitive(ocr[oi]))).replace(/\n/g, '<br>') + '</div>');
        h.push('</div>');
      } else {
        h.push('<p class="ocr muted">OCR 原文：（无）</p>');
      }
      h.push('</div>');
    }
    h.push('</div>');
  }
  h.push('</section>');
  if (manualHtml) h.push(manualHtml);
  h.push('<footer>由 LifeProgress 生成 · ' + _htmlEscape(new Date().toLocaleString()) + '</footer>');
  h.push('</body></html>');
  return h.join('\n');
}

async function exportMarkdownDay(dayKey, opts, preloadedLog, manualNotes) {
  opts = opts || {};
  const withOverview = opts.withOverview !== false;
  const withDetail = opts.withDetail !== false;
  // 手动补记（并行模块 services/manual.js；缺失时 _loadManualNotes 返回 []）
  // 复用调用方已加载的 manual notes（exportDay 传入），否则自行加载一次，避免重复读盘
  const notes = manualNotes || await _loadManualNotes(dayKey);
  const manualMd = _manualNotesMd(notes);
  // 复用调用方已加载的 masked log（exportDay 传入），否则自行加载一次
  let log = preloadedLog || await _loadDayLogMasked(dayKey);
  let md;
  if (!log) {
    md = '# ' + dayKey + ' 日志概览与详情\n\n（当日无任何数据：无截图小结、无日记、无详细日志）\n';
  } else {
    md = _renderMarkdown(log, dayKey, withOverview, withDetail);
  }
  return manualMd ? md + '\n\n' + manualMd : md;
}

async function buildDayHTML(dayKey) {
  const manualNotes = await _loadManualNotes(dayKey);
  const manualHtml = _manualNotesHtml(manualNotes);
  let log = await _loadDayLog(dayKey);
  if (!log) log = await _fallbackLog(dayKey);
  if (log) log = await _applyLogMask(log);
  // P2 隐私：进程名/窗口关键词命中的 bullet/段整条剔除（不进 HTML 导出，恒生效）
  if (log) log = PRIV.filterLogExcluded(log);
  if (!log) log = { date: dayKey, overview: {}, sections: [] };
  return _renderDayHTML(log, dayKey, manualHtml);
}

module.exports = { exportMarkdownDay, buildDayHTML, _renderDayText, _renderDayHTML };
