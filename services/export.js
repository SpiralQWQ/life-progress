// export.js — 日志导出（Markdown / 纯文本 / 自包含 HTML / 截图 / 敏感遮蔽）
//
// 依赖：
//   ../config        → C：ROOT/SUMM_DIR/DIARY_DIR/LOG_DETAIL_DIR（均由 _dataRoot||BASE 推导）
//   ./summary        → S：loadSummaries / listBlockKeysForDate / collectBlockRecords / loadDiary
//   ./helpers        → _atomicWriteJson / _sanitizeError
//   ./date-utils-shared → dateKey / zeroPad2
//   ./customize      → applyToLog(log) + maskSensitive(text)（并行模块，缺失时降级为 _sanitizeError）
//   ./manual         → M：listManualNotes(dayKey)（并行模块，缺失时降级为空数组）
//
// 注意：services/ 下不得 require("../main")；日志详情数据由 fs 直接读取
//       path.join(C.LOG_DETAIL_DIR, dayKey + ".json")（main.js organizeDay 写入）。
//
// 导出 API：
//   exportMarkdownDay(dayKey, {withOverview, withDetail}) → Promise<string>
//   buildDayHTML(dayKey)                                   → Promise<string>（自包含，供 printToPDF）
//   exportDay(dayKey, opts)                                → Promise<{rootDir, files:[{relative,size}]}>
//   exportRange(fromDay, toDay)                            → Promise<{rootDir, files}>
//
// 导出目录 = path.join(C.LOG_DETAIL_DIR, "..", "exports")。全部容错：单文件失败记录不中断。

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const C = require('../config');
const S = require('./summary');
const { _atomicWriteJson, _atomicWriteText, _sanitizeError, rangeDayKeys } = require('./helpers');
const { zeroPad2, parseBlockKey } = require('./date-utils-shared');
const { buildSections } = require('./sections'); // 日志分段单一真源：bullets→sections 聚类（_groupSections / main.js _buildSections 共用）
const PRIV = require('./privacy'); // P2 隐私排除列表执行层（进程名/窗口关键词整条排除 + PII 打码）

// ── customize（并行 Agent 新建）：缺失/损坏时降级，不阻断模块加载 ──
let customize = null;
try { customize = require('./customize'); } catch (e) { customize = null; }

// ── manual（并行 Agent 新建，手动补记）：缺失/损坏时降级，不阻断模块加载 ──
let manual = null;
try { manual = require('./manual'); } catch (e) { manual = null; }

// 对单个文本做敏感遮蔽；委托 privacy.js 执行层（customize.maskSensitive 三件套 + 用户追加的
// PII 正则），使全部导出渲染路径（Markdown/HTML/文本/JSON）自动覆盖自定义 PII 正则。
// C.privacyMaskExport=false 时关闭整体遮蔽（privacy-set IPC 开关；缺省 true 保持打码）。
function maskSensitive(text) {
  if (C.privacyMaskExport === false) return text;
  if (text === null || text === undefined) return text;
  if (typeof text !== 'string') return text;
  try { return PRIV.maskText(text); } catch (e) { /* 回退 */ }
  try { return _sanitizeError(text); } catch (e) { return text; }
}

// 对整份 log 做自定义层处理（customize.applyToLog 为异步、返回深拷贝副本）；失败回退原对象。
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

// ── 导出隐私遮蔽：summaries / diary 深拷贝后对敏感字段打码 ──
// 打码范围：description/software/ocrText/notes/activity 等摘要字段，以及
// summary/top3/highlights/todos/suggestions/tips 等日记字段（含字符串与字符串数组）。
// 结构字段（日期/块键/项目/分类/计数/错误标记）原样保留；绝不修改原始数据、绝不阻断导出。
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

// 还原源 JSON 是否跳过打码：opts.rawForRestore===true 或 C.rawRestoreExport===true 任一命中时，
// summaries.json/diary.json/log-details.json/manual-notes.json 及 full-export JSON 写入「原始未打码」
// 数据，保证导出→还原往返无损；缺省（共享导出）仍按 _maskExportFields 打码。该标志独立于
// C.privacyMaskExport（后者只控制 human-readable 渲染的 maskSensitive，不影响还原源）。
function _restoreRaw(opts) {
  if (opts && opts.rawForRestore === true) return true;
  return C.rawRestoreExport === true;
}

// ── 手动补记（services/manual.js 为并行 Agent 新建模块，契约：listManualNotes(dayKey) → 数组） ──
// 读取当日手动补记；模块缺失 / 返回非数组 / 读取异常一律回退 []，绝不 throw、绝不阻断导出。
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

// 从补记对象提取字段（兼容多种命名：title/subject/project/activity、content/text/description、note/remark/notes 等）
function _noteField(note, names) {
  if (note && typeof note === 'object') {
    for (let i = 0; i < names.length; i++) {
      const v = note[names[i]];
      if (typeof v === 'string' && v) return v;
    }
  }
  return '';
}
function _noteTitle(note) {
  const t = maskSensitive(_noteField(note, ['title', 'subject', 'project', 'activity', 'name']));
  return t || '（未命名补记）';
}
function _noteStart(note) { return _noteField(note, ['start', 'begin', 'startTime', 'from']); }
function _noteEnd(note) { return _noteField(note, ['end', 'endTime', 'to']); }
function _noteContent(note) { return maskSensitive(_noteField(note, ['content', 'text', 'description', 'body'])); }
function _noteRemark(note) { return maskSensitive(_noteField(note, ['note', 'remark', 'notes', 'userNotes'])); }

// Markdown 手动补记段：## 📝 手动补记 + 每条 **HH:mm–HH:mm** 标题 + 内容全文 + 备注；无补记返回 ''
function _manualNotesMd(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const lines = [];
  lines.push('## 📝 手动补记');
  lines.push('');
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n || typeof n !== 'object') continue;
    lines.push('### **' + (_noteStart(n) || '??:??') + '–' + (_noteEnd(n) || '??:??') + '** ' + _noteTitle(n));
    lines.push('');
    const content = _noteContent(n);
    if (content) lines.push(content.replace(/\r?\n/g, '\n\n'));
    else lines.push('（无内容）');
    lines.push('');
    const remark = _noteRemark(n);
    if (remark) { lines.push('**备注**：'); lines.push(remark.replace(/\r?\n/g, '\n')); lines.push(''); }
  }
  return lines.join('\n');
}

// 纯文本手动补记段（exportDay 的 .txt 用）；无补记返回 ''
function _manualNotesText(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const out = [];
  out.push('');
  out.push('【手动补记】');
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n || typeof n !== 'object') continue;
    out.push('  ' + (_noteStart(n) || '??:??') + '-' + (_noteEnd(n) || '??:??') + ' ' + _noteTitle(n));
    const content = _noteContent(n);
    if (content) out.push('    内容：' + content.replace(/\r?\n/g, '\n    '));
    const remark = _noteRemark(n);
    if (remark) out.push('    备注：' + remark.replace(/\r?\n/g, '\n    '));
  }
  return out.join('\n');
}

// HTML 手动补记块（buildDayHTML 用，注入 footer 前）；无补记返回 ''
function _manualNotesHtml(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const h = [];
  h.push('<section class="manual">');
  h.push('<h2>📝 手动补记</h2>');
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n || typeof n !== 'object') continue;
    const content = _htmlEscape(_noteContent(n));
    const remark = _htmlEscape(_noteRemark(n));
    h.push('<div class="section manual-item">');
    h.push('<h3><b>' + _htmlEscape((_noteStart(n) || '??:??') + '–' + (_noteEnd(n) || '??:??')) + '</b> ' + _htmlEscape(_noteTitle(n)) + '</h3>');
    h.push('<p class="desc">' + (content ? content.replace(/\n/g, '<br>') : '（无内容）') + '</p>');
    if (remark) h.push('<p class="note"><b>备注：</b>' + remark.replace(/\n/g, '<br>') + '</p>');
    h.push('</div>');
  }
  h.push('</section>');
  return h.join('\n');
}

// ── 路径工具 ──
// 导出根目录 = <dataRoot>/exports，dataRoot = path.join(C.LOG_DETAIL_DIR, "..")
function _exportsDir() { return path.join(C.LOG_DETAIL_DIR, '..', 'exports'); }
function _exportRootFor(dayKey) { return path.join(_exportsDir(), dayKey); }

// 读取日志详情页 JSON（main.js organizeDay 写入，缺失/损坏 → null）
async function _loadDayLog(dayKey) {
  const DIRENC = require('./dirEncrypt'); // 目录级可选 AES-GCM 加密（P3）：日志详情读取透明解密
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

// ── 格式化工具 ──
function _fmtDuration(minutes) {
  const m = Number(minutes) || 0;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h > 0) return h + '小时' + (r ? r + '分钟' : '');
  return m + '分钟';
}

// 分布文字化：{名称: 计数} → "名称 计数次(百分比%)、..."（unit 控制单位词）
// PII：分布键为项目/分类名，渲染一律过 maskSensitive 打码（与 _renderStatsSnapshotMd 行键打码一致），
// 覆盖区间导出 summary.md（_renderRangeSummaryMd）及全部 human-readable 渲染路径。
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

// ── 自由标签输出（Logseq/Joplin 风格 #tag） ──
// _tagsHash：' #tag1 #tag2'（前导空格，供内联拼接）；_tagsLabel：'**标签**：#tag1 #tag2'（供 Markdown 独立行）；
// _tagsHtml：'<span class="tag-chip">#tag</span>...'（供 HTML）。标签不做敏感打码（用户自控短标签，保持可读）。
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

// 块 key（yyyy-MM-dd_HH-mm）→ 起止 HH:mm
// 块 key 解析委托 date-utils-shared.parseBlockKey —— 单一解析源头，消除跨文件重复正则。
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

// 日期区间遍历（from→to 含两端；from>to 时自动对调）——遍历逻辑委托共享 helpers.rangeDayKeys
// 上限 MAX_RANGE_DAYS 天（与 kanban.js=90 / analytics.aggregateBy=366 同量级，防失控）：
// 非法/超大区间（如 1900-01-01~2999-12-31 约 40 万天）在 rangeDayKeys 生成后立即截断，
// 避免 exportRange/exportJsonRange/exportRangeToLogseq 共用本函数时逐日导出/聚合触发
// 文件描述符 / 内存 / 磁盘耗尽（main.js 的 export-range/export-json-range/export-range-to-logseq
// 只校验日期格式、不限制区间跨度）。
var MAX_RANGE_DAYS = 366;
// 返回 {keys, truncated}：keys 为升序日期键（旧→新）；超过 MAX_RANGE_DAYS 时保留最近 N 天
// （取 keys 末尾 slice(len-MAX)），并置 truncated=true 供调用方（exportRange 等）向 UI 提示
// 区间被截断。旧实现 keys.slice(0, MAX) 保留最旧 N 天、静默丢弃最近一年，属数据丢失。
function _rangeInfo(fromDay, toDay) {
  if (String(fromDay) > String(toDay)) { const t = fromDay; fromDay = toDay; toDay = t; }
  const keys = rangeDayKeys(String(fromDay), String(toDay));
  if (keys && keys.length > MAX_RANGE_DAYS) {
    return { keys: keys.slice(Math.max(0, keys.length - MAX_RANGE_DAYS)), truncated: true };
  }
  return { keys: keys, truncated: false };
}
// _rangeKeys 保持返回数组（兼容 _aggregateRange/exportJsonRange/exportStatsSnapshot/
// exportRangeToLogseq 等既有调用），截断策略与 _rangeInfo 一致（保留最近 N 天）。
function _rangeKeys(fromDay, toDay) {
  return _rangeInfo(fromDay, toDay).keys;
}

// ── HTML 转义（buildDayHTML 使用） ──
function _htmlEscape(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── 兜底：当日无 log-details 时，由 summaries + diary 构造一份伪 log（仅防导出中断） ──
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

// 加载当日日志并应用自定义打码 + P2 隐私排除（合并 _loadDayLog → _fallbackLog →
// _applyLogMask → PRIV.filterLogExcluded），供 exportDay 一次性读取复用，
// 避免 .md / .txt / log-details.json 三处重复读盘。
async function _loadDayLogMasked(dayKey) {
  let log = await _loadDayLog(dayKey);
  if (!log) log = await _fallbackLog(dayKey);
  if (log) log = await _applyLogMask(log);
  // P2 隐私：进程名/窗口关键词命中的 bullet/段整条剔除（不进导出，恒生效）
  if (log) log = PRIV.filterLogExcluded(log);
  return log;
}

// 把连续 bullet 聚类成 section（间隔>C.SECTION_GAP_IDLE_MINUTES min / 主导项目或分类变化 → 新段）。
// 算法已收敛到 services/sections.js buildSections（与 main.js _buildSections 共用单一真源，杜绝语义漂移）
function _groupSections(bullets) {
  return buildSections(bullets, {
    idleMinutes: C.SECTION_GAP_IDLE_MINUTES,
    gapMinutesFn: (prev, b) => _hmGapMinutes(prev.end, b.start)
  });
}

// ── Markdown 渲染（概览+详情全量，userNotes/autoSummary 过 maskSensitive） ──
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

// ── 纯文本简化版（exportDay 的 .txt） ──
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

// ── 自包含 HTML（内联 CSS，概览+详情全量，供 Electron printToPDF） ──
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
].join('\n');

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
  h.push('<footer>由 ScreenshotAnalyzer 生成 · ' + _htmlEscape(new Date().toLocaleString()) + '</footer>');
  h.push('</body></html>');
  return h.join('\n');
}

// ── 公开 API ──

// exportMarkdownDay：Markdown 全文（概览+详情都必须包含、内容丰富详细、严禁截断）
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

// buildDayHTML：完整自包含 HTML（内联 CSS，概览+详情全量），供 Electron printToPDF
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

// exportDay：导出单日完整包 → <dataRoot>/exports/<dayKey>/
async function exportDay(dayKey, opts) {
  opts = opts || {};
  const rootDir = _exportRootFor(dayKey);
  await fsp.mkdir(rootDir, { recursive: true });
  const files = [];
  // 备份形状镜像目标：单日包 root=本日目录；区间包（exportRange 传入）为 <from>_<to> 根。
  // packageFiles = 镜像文件相对 packageRoot 的清单，供 main.js _importDataFromDir
  // （要求包根含 YYYY-MM 截图目录 / summaries/ / diaries/）识别并完整还原。
  const packageRoot = opts.packageRoot || rootDir;
  const packageFiles = [];

  // 还原源是否写原始未打码数据：rawForRestore=true 时 JSON 还原源（summaries/diary/log-details/
  // manual-notes + 备份镜像）无损，共享导出保持打码（human-readable 渲染一律走打码版 log）
  const rawRestore = _restoreRaw(opts);

  // 当日日志（打码后）只读取一次，供 .md / .txt / log-details.json 复用，避免重复读盘
  const log = await _loadDayLogMasked(dayKey);
  // rawForRestore 时另取一份「原始未打码」日志供 log-details.json 无损还原（渲染仍用打码版）
  let logRaw = null;
  if (rawRestore) {
    logRaw = await _loadDayLog(dayKey);
    if (!logRaw) logRaw = await _fallbackLog(dayKey);
  }

  // 手动补记只读取一次，供 .md / .txt / manual-notes.json 复用，避免重复读盘
  const manualNotes = await _loadManualNotes(dayKey);

  // 1. <dayKey>.md —— exportMarkdownDay 全量（复用已加载的 masked log 与 manual notes）
  const md = await exportMarkdownDay(dayKey, opts, log, manualNotes);
  await _atomicWriteText(path.join(rootDir, dayKey + '.md'), md);
  files.push({ relative: dayKey + '.md', size: _strBytes(md) });

  // 2. <dayKey>.txt —— 纯文本简化版（末尾追加手动补记，保持内容完整）
  const txt = _renderDayText(log || { date: dayKey }, dayKey) + _manualNotesText(manualNotes);
  await _atomicWriteText(path.join(rootDir, dayKey + '.txt'), txt);
  files.push({ relative: dayKey + '.txt', size: _strBytes(txt) });

  // 3. summaries.json —— 当日 10 分钟小结数组（共享导出：P2 排除 + 敏感字段打码；
  //    rawForRestore：写入原始未打码数据，保证还原无损）
  const summs = rawRestore
    ? (await S.loadSummaries(dayKey))
    : _maskExportFields(PRIV.filterBlocksExcluded(await S.loadSummaries(dayKey)));
  await _atomicWriteJson(path.join(rootDir, 'summaries.json'), summs);
  files.push({ relative: 'summaries.json', size: _jsonBytes(summs) });

  // 4. diary.json —— 当日日记（缺失不写，避免空占位文件被还原成假空日记；共享导出对
  //    summary/top3/highlights/todos/suggestions/tips 打码；rawForRestore 写入原始数据保证还原保真）
  const diary = rawRestore
    ? (await S.loadDiary(dayKey))
    : _maskExportFields(PRIV.filterExcluded(await S.loadDiary(dayKey)));
  const diaryOut = diary;
  if (diaryOut) {
    await _atomicWriteJson(path.join(rootDir, 'diary.json'), diaryOut);
    files.push({ relative: 'diary.json', size: _jsonBytes(diaryOut) });
  }

  // 4b. manual-notes.json —— 结构化手动补记快照（恢复端可据此重建 manual 存储；
  //    共享导出内容打码；rawForRestore 写入原始数据保证还原保真、防重复注入）
  const notesOut = { notes: Array.isArray(manualNotes) ? (rawRestore ? manualNotes : _maskExportFields(manualNotes)) : [] };
  await _atomicWriteJson(path.join(rootDir, 'manual-notes.json'), notesOut);
  files.push({ relative: 'manual-notes.json', size: _jsonBytes(notesOut) });

  // 4b2. user-custom/ —— 递归拷贝用户自定义层（项目别名、分类覆盖、天标签、goals.json，
  // 及 pipes/ 等子目录：pipes 插件 state.json / out/*.md），复用 backup-data 同源
  // summary.copyDirContents —— 覆盖范围与 main.js backup 的 DATA_SIBLING_DIRS ['user-custom']
  // 一致，使目录导出包不再静默丢弃 pipes 插件定义/调度状态/生成报告。
  try {
    const ucSrc = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom');
    const ucDstDir = path.join(rootDir, 'user-custom');
    const ucCopy = await S.copyDirContents(ucSrc, ucDstDir, false);
    if (ucCopy.copied || ucCopy.overwritten) {
      // 源目录 1:1 递归复制，按源枚举生成 manifest 文件清单（避免复用旧导出目录时的残留文件污染）
      const collect = async (dir, rel) => {
        let entries = [];
        try { entries = await fsp.readdir(dir); } catch (e) { return; }
        for (const e of entries) {
          const p = path.join(dir, e);
          const r = rel + '/' + e;
          let st = null;
          try { st = await fsp.stat(p); } catch (e2) { continue; }
          if (st.isDirectory()) { await collect(p, r); continue; }
          files.push({ relative: r, size: st.size });
        }
      };
      await collect(ucSrc, 'user-custom');
    }
  } catch (e) { console.warn('[export] user-custom copy failed', dayKey, _sanitizeError(e && e.message)); }

  // 4c. log-details.json —— 当日日志详情结构化副本（共享导出已打码；rawForRestore 写入
  //     原始未打码日志 logRaw），导出包可确定性还原完整日志
  const logOut = (log || logRaw) ? (rawRestore ? (logRaw || log) : _maskExportFields(log)) : null;
  if (logOut) {
    await _atomicWriteJson(path.join(rootDir, 'log-details.json'), logOut);
    files.push({ relative: 'log-details.json', size: _jsonBytes(logOut) });
  }

  // 4d. 备份形状镜像 —— 以 main.js _importDataFromDir 认可的 backup 布局，把当日
  //     summaries/diary/log-details/manual-notes 镜像到包根：<packageRoot>/summaries/、
  //     diaries/、log-details/、manual-notes/ 下各一份 <dayKey>.json（截图 hour 布局
  //     镜像见步骤 5）。diary/log-details 仅在当日有真实数据时镜像，避免空占位
  //     {date,note:'no diary'} 文件被还原成假空日。使单日/区间导出包通过结构预校验，
  //     可作为完整还原源导入。
  {
    const _mirrorJson = async (sub, payload) => {
      try {
        const dir = path.join(packageRoot, sub);
        await fsp.mkdir(dir, { recursive: true });
        const p = path.join(dir, dayKey + '.json');
        await _atomicWriteJson(p, payload);
        const mst = await fsp.stat(p);
        packageFiles.push({ relative: sub + '/' + dayKey + '.json', size: mst.size });
      } catch (e4) { console.warn('[export] backup-mirror write failed for', sub, dayKey, _sanitizeError(e4 && e4.message)); }
    };
    await _mirrorJson('summaries', summs);
    if (diaryOut) await _mirrorJson('diaries', diaryOut);
    if (logOut) await _mirrorJson('log-details', logOut);
    await _mirrorJson('manual-notes', notesOut);
  }

  // 4e. imported/ —— 当日导入条目（importer.js mergePreserve 落盘 dataRoot/imported/<dayKey>.json）
  //     镜像到 <packageRoot>/imported/<dayKey>.json，与 4d backup-shape 镜像一致；非空才写。
  //     隐私 gate：与 summaries/diary/log-details 等还原源同 gate —— 共享导出（rawForRestore=false）
  //     写 _maskExportFields(PRIV.filterBlocksExcluded(...)) 打码版，仅 rawForRestore 无损导出写原始
  //     未打码条目（保证还原保真度）。使目录式导出→导入往返不静默丢失导入数据
  //     （main.js backup/import 经 DATA_SIBLING_DIRS 迭代还原 imported 目录）。
  try {
    const imp = require('./importer');
    const impEntries = await imp.readImportedEntries(dayKey);
    if (Array.isArray(impEntries) && impEntries.length) {
      const impDir = path.join(packageRoot, 'imported');
      await fsp.mkdir(impDir, { recursive: true });
      const impPath = path.join(impDir, dayKey + '.json');
      const impOut = { entries: rawRestore ? impEntries : _maskExportFields(PRIV.filterBlocksExcluded(impEntries)) };
      await _atomicWriteJson(impPath, impOut);
      const impStat = await fsp.stat(impPath);
      packageFiles.push({ relative: 'imported/' + dayKey + '.json', size: impStat.size });
    }
  } catch (e) { console.warn('[export] imported backup-mirror failed', dayKey, _sanitizeError(e && e.message)); }

  // 5. screenshots/ —— 对当日每块 collectBlockRecords(bk).pngs 复制进来（单张失败跳过）
  let screenshotCount = 0;
  // 5-raw: 当日全部块 data.json 原始 OCR 记录聚合（collectBlockRecords.records）。
  // 目录式导出还原（main.js _importDataFromDir）只还原截图与结构化 store，raw 记录此前
  // 随原始 hour 目录删除而丢失 —— 这里把 data.json 镜像进包 + 聚合 records.json，使
  // 无 log-details.json 的日期也能往返还原 raw OCR 活动文本（不依赖 GLM 重 OCR）。
  const dayRecords = [];
  // 压缩专用日期：raw hour 目录已被 compress-date-data + delete-date-screenshots 移除，
  // 截图仅存于压缩归档中 —— 提前定位，供 5b 在截图数为 0 时兜底携带。
  let compressedArchivePath = null;
  try { compressedArchivePath = await S.findCompressedArchive(dayKey); } catch (e) { compressedArchivePath = null; }
  if (opts.includeScreenshots !== false) {
    const screenDir = path.join(rootDir, 'screenshots');
    try { await fsp.mkdir(screenDir, { recursive: true }); } catch (e) { console.warn('[export] mkdir screenshots failed', _sanitizeError(e && e.message)); }
    let bks = [];
    try { bks = await S.listBlockKeysForDate(dayKey); } catch (e) { console.warn('[export] listBlockKeysForDate failed', dayKey, _sanitizeError(e && e.message)); }
    // 5-raw-b 去重：data.json 按 hour（yyyy-MM-dd_HH）共享一个目录，多块同小时只镜像一次，
    // 避免同一 data.json 被 copyFile 到相同目标并在 packageFiles/manifest 中出现重复条目。
    const _mirroredDataHours = new Set();
    for (let i = 0; i < bks.length; i++) {
      let rec = null;
      try { rec = await S.collectBlockRecords(bks[i]); } catch (e) { console.warn('[export] collectBlockRecords failed', bks[i], _sanitizeError(e && e.message)); }
      if (!rec || !Array.isArray(rec.pngs)) continue;
      // 5-raw-a: 聚合本块 data.json 原始 OCR 记录（image/ocrText/...），供 records.json 还原
      if (Array.isArray(rec.records) && rec.records.length) {
        for (let ri = 0; ri < rec.records.length; ri++) dayRecords.push(rec.records[ri]);
      }
      // 5-raw-b: 备份形状镜像 data.json —— <packageRoot>/<mon>/<hour>/data.json，
      // 与截图 hour 布局镜像并列，供 main.js _importDataFromDir 还原原始记录。
      // 隐私 gate：data.json 为未打码原始 OCR 记录，共享导出（rawForRestore=false）若写入
      // 即绕过 P2 隐私打码层（与 summaries/diary/log-details 等还原源同 gate）——仅 rawForRestore
      // 无损导出携带，共享导出保留打码的 log-details.json 作还原源。
      if (rawRestore) {
        const mon = bks[i].slice(0, 7);
        const hour = bks[i].slice(0, 13);
        const hourKey = mon + '/' + hour;
        // 同小时多块共享同一 data.json 目标目录 —— 仅首个块执行镜像/入清单，避免重复 I/O 与清单重复条目
        if (!_mirroredDataHours.has(hourKey)) {
          _mirroredDataHours.add(hourKey);
          try {
            const recSrc = path.join(rec.dir, 'data.json');
            const recDstDir = path.join(packageRoot, mon, hour);
            await fsp.mkdir(recDstDir, { recursive: true });
            await fsp.copyFile(recSrc, path.join(recDstDir, 'data.json'));
            const recSt = await fsp.stat(path.join(recDstDir, 'data.json'));
            packageFiles.push({ relative: hourKey + '/data.json', size: recSt.size });
          } catch (e2r) { console.warn('[export] backup-mirror data.json copy failed', bks[i], _sanitizeError(e2r && e2r.message)); }
        }
      }
      for (let j = 0; j < rec.pngs.length; j++) {
        try {
          const fname = rec.pngs[j];
          const src = path.join(rec.dir, fname);
          const dst = path.join(screenDir, fname);
          await fsp.copyFile(src, dst);
          const st = await fsp.stat(dst);
          files.push({ relative: 'screenshots/' + fname, size: st.size });
          // 备份形状镜像：按块 key 还原 hour 布局 <packageRoot>/<yyyy-MM>/<yyyy-MM-dd_HH>/，
          // 供 main.js _importDataFromDir 的截图导入循环识别（单张失败不中断）。
          {
            const mon = bks[i].slice(0, 7);
            const hour = bks[i].slice(0, 13);
            try {
              const mirDir = path.join(packageRoot, mon, hour);
              await fsp.mkdir(mirDir, { recursive: true });
              await fsp.copyFile(src, path.join(mirDir, fname));
              const mst = await fsp.stat(path.join(mirDir, fname));
              packageFiles.push({ relative: mon + '/' + hour + '/' + fname, size: mst.size });
            } catch (e2m) { console.warn('[export] backup-mirror screenshot copy failed', bks[i], _sanitizeError(e2m && e2m.message)); }
          }
          screenshotCount++;
        } catch (e2) { console.warn('[export] copy screenshot failed', bks[i], _sanitizeError(e2 && e2.message)); }
      }
    }
    // 5-raw-c: 当日原始 OCR 记录聚合包 <rootDir>/records.json（[{image,ocrText,...}]），
    // 供还原端恢复 raw 记录；当日无记录时跳过写入（不产生空文件）。
    // 隐私 gate：records 为未打码原始 OCR，共享导出写入即绕过 P2 打码层 —— 仅 rawForRestore
    // 无损导出携带（与 5-raw-b data.json 镜像、summaries/diary/log-details 还原源同 gate）。
    if (rawRestore && dayRecords.length) {
      try {
        await _atomicWriteJson(path.join(rootDir, 'records.json'), dayRecords);
        const rSt = await fsp.stat(path.join(rootDir, 'records.json'));
        files.push({ relative: 'records.json', size: rSt.size });
      } catch (e3r) { console.warn('[export] records.json write failed', dayKey, _sanitizeError(e3r && e3r.message)); }
    }
  }

  // 5b. 压缩归档兜底 —— 当日存在压缩归档时，将归档拷入 archives/，
  // 使 compressed-only 日期（compress-date-data + delete-date-screenshots 移除 raw 目录）
  // 及部分压缩但仍有残留 raw 截图的日期的截图不被静默丢弃（残留 raw 截图一并保留，
  // 归档才是完整副本）；镜像 main.js backup 归档携带逻辑（_seenArchiveDests 按 basename 去重）。
  // archiveCarried 标记归档是否成功携带 —— 供步骤 6 在截图数为 0 时修正 manifest（见下）。
  let archiveCarried = false;
  if (opts.includeScreenshots !== false && compressedArchivePath) {
    const _seenArchiveDests = new Set();
    const archBase = path.basename(compressedArchivePath);
    const archDest = path.join(rootDir, 'archives', archBase);
    if (!_seenArchiveDests.has(archDest)) {
      _seenArchiveDests.add(archDest);
      try {
        await fsp.mkdir(path.join(rootDir, 'archives'), { recursive: true });
        await fsp.copyFile(compressedArchivePath, archDest);
        const archStat = await fsp.stat(archDest);
        files.push({ relative: 'archives/' + archBase, size: archStat.size });
        archiveCarried = true;
      } catch (e) { console.warn('[export] archive copy failed', dayKey, _sanitizeError(e && e.message)); }
    }
  }

  // 6. manifest.json —— {date, files, generatedAt}
  // 单日包时镜像文件与包文件同根，一并纳入 manifest；区间包由 exportRange 汇总（packageFiles 相对区间根）。
  // masked 标记：非 rawForRestore（共享导出）时还原源（summaries/diaries/log-details/manual-notes/
  // imported）已 _maskExportFields 打码成 *** 占位，必须显式标记，供 main.js _importDataFromDir
  // 导入时识别拒绝，防止打码占位静默覆盖真实 PII（与 exportJsonDay/exportJsonRange payload.masked 同构）。
  if (packageRoot === rootDir) { for (let i = 0; i < packageFiles.length; i++) files.push(packageFiles[i]); }
  const manifest = { date: dayKey, generatedAt: Date.now(), files: files.map(function (f) { return f.relative; }), screenshotCount: screenshotCount, masked: !rawRestore };
  // compressed-only 日（raw hour 目录已被 compress-date-data + delete-date-screenshots 移除，
  // 截图只存于 5b 携带的归档中）：screenshotCount 若仍为 0 会把本含截图的天误报为 0 张 ——
  // 用当日 summaries 的 recordCount 汇总作为归档覆盖数（与行 351 screenshotCount 同源，
  // 无需解压 zip），并显式标记 compressedArchive 供消费方识别；汇总为 0 时以占位 1 兜底
  // （归档已携带说明存在截图源）。残留 raw 截图的天（screenshotCount>0）保持真实计数。
  if (archiveCarried) {
    manifest.compressedArchive = true;
    if (manifest.screenshotCount === 0) {
      const covered = Array.isArray(summs)
        ? summs.reduce(function (a, s) { return a + (Number(s && s.recordCount) || 0); }, 0)
        : 0;
      manifest.screenshotCount = covered > 0 ? covered : 1;
    }
  }
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });

  return { rootDir: rootDir, files: files, packageFiles: packageFiles };
}

// ── exportRange 聚合（aggregateRange 的 totals 统计表数据源） ──
async function _aggregateRange(fromDay, toDay) {
  const dayKeys = _rangeKeys(fromDay, toDay);
  const days = [];
  const totals = { blocks: 0, screenshots: 0, minutes: 0, activeDays: 0, projects: {}, categories: {} };
  for (let i = 0; i < dayKeys.length; i++) {
    const dk = dayKeys[i];
    try {
      let summs = await S.loadSummaries(dk);
      // P2 隐私：进程名/窗口关键词命中的块整条剔除（不进入区间统计表/项目分布）
      summs = PRIV.filterBlocksExcluded(summs);
      // 与 analytics.aggregateDay 口径一致：先经 customize.applyToSummaries 归一
      // （别名/分类覆盖），再统计，保证导出 summary.md 与 App 内统计面板一致。
      if (Array.isArray(summs) && customize && typeof customize.applyToSummaries === 'function') {
        try {
          const norm = await customize.applyToSummaries(summs);
          if (Array.isArray(norm)) summs = norm;
        } catch (e2) { console.warn('[exportRange] customize.applyToSummaries failed for', dk, _sanitizeError(e2 && e2.message)); }
      }
      if (!Array.isArray(summs) || !summs.length) { days.push({ date: dk, blocks: 0, screenshots: 0 }); continue; }
      const blocks = summs.length;
      const shots = summs.reduce(function (a, s) { return a + (Number(s.recordCount) || 0); }, 0);
      days.push({ date: dk, blocks: blocks, screenshots: shots });
      totals.blocks += blocks;
      totals.screenshots += shots;
      totals.minutes += blocks * C.BLOCK_MINUTES;
      totals.activeDays++;
      for (let j = 0; j < summs.length; j++) {
        const s = summs[j];
        if (s && s.project) totals.projects[s.project] = (totals.projects[s.project] || 0) + 1;
        const c = (s && s.category) || '未知';
        totals.categories[c] = (totals.categories[c] || 0) + 1;
      }
    } catch (e) {
      console.warn('[exportRange] aggregate failed for', dk, _sanitizeError(e && e.message));
      days.push({ date: dk, blocks: 0, screenshots: 0, error: true });
    }
  }
  return { from: fromDay, to: toDay, dayCount: dayKeys.length, days: days, totals: totals };
}

// 区间汇总统计表 Markdown
function _renderRangeSummaryMd(fromDay, toDay, agg) {
  const t = (agg && agg.totals) || {};
  const lines = [];
  lines.push('# ' + fromDay + ' 至 ' + toDay + ' 导出总览');
  lines.push('');
  lines.push('**统计区间**：' + fromDay + ' ~ ' + toDay + '（' + (agg ? agg.dayCount : 0) + ' 天）');
  lines.push('**活跃天数**：' + (t.activeDays || 0) + ' 天');
  lines.push('**汇总块数**：' + (t.blocks || 0) + ' 个（约 ' + _fmtDuration(t.minutes) + '）');
  lines.push('**截图总数**：' + (t.screenshots || 0) + ' 张');
  lines.push('**分类占比**：' + _catBreakdownText(t.categories));
  lines.push('**项目分布**：' + _distText(t.projects, '块'));
  lines.push('');
  lines.push('## 每日明细');
  lines.push('');
  lines.push('| 日期 | 块数 | 截图数 |');
  lines.push('| --- | --- | --- |');
  const days = (agg && Array.isArray(agg.days)) ? agg.days : [];
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    lines.push('| ' + d.date + ' | ' + (d.blocks || 0) + ' | ' + (d.screenshots || 0) + ' |');
  }
  return lines.join('\n');
}

// exportRange：<from>_<to>/ 下逐日子目录 exportDay + 根 summary.md（totals 统计表）
async function exportRange(fromDay, toDay, opts) {
  // 区间归一：from>to 时先对调本地变量，使目录名/统计表头/manifest 与 _rangeInfo 实际聚合的
  // 升序区间一致（_rangeInfo 内部对调仅作用于其局部变量，不影响本函数的命名）。
  if (String(fromDay) > String(toDay)) { const t = fromDay; fromDay = toDay; toDay = t; }
  const rangeInfo = _rangeInfo(fromDay, toDay);
  // 区间被截断（跨度 > MAX_RANGE_DAYS）时硬性拒绝，绝不静默丢最旧数据：目录/manifest 若仍按
  // 完整 <from>_<to> 命名而实际只导出最近 366 天，会被误认为全量备份 → 直接报 range_too_large。
  if (rangeInfo.truncated) return { ok: false, reason: 'range_too_large', maxDays: MAX_RANGE_DAYS };
  const rootDir = path.join(_exportsDir(), fromDay + '_' + toDay);
  await fsp.mkdir(rootDir, { recursive: true });
  const files = [];
  const dayKeys = rangeInfo.keys;
  // 区间被截断时（跨度 > MAX_RANGE_DAYS，keys 截为最近 366 天），实际导出从 keys[0] 起：
  // manifest.from / summary.md 表头须报告真实覆盖起点，不能写满请求区间（避免声称不存在的覆盖）。
  const effFrom = (rangeInfo.truncated && dayKeys.length) ? dayKeys[0] : fromDay;
  for (let i = 0; i < dayKeys.length; i++) {
    const dk = dayKeys[i];
    try {
      // 透传 opts（如 rawForRestore）使区间包还原源（summaries/diary/log-details/manual-notes）同样可无损
      const r = await exportDay(dk, Object.assign({ packageRoot: rootDir }, opts || {}));
      for (let j = 0; j < r.files.length; j++) {
        files.push({ relative: dk + '/' + r.files[j].relative, size: r.files[j].size });
      }
      // 备份形状镜像（summaries/diaries/log-details/manual-notes + hour 布局截图）已写到
      // 区间根 packageRoot，相对路径不加 dk/ 前缀，使区间包可被 _importDataFromDir 还原。
      if (r.packageFiles && r.packageFiles.length) {
        for (let j = 0; j < r.packageFiles.length; j++) files.push(r.packageFiles[j]);
      }
    } catch (e) { console.warn('[exportRange] exportDay failed for', dk, _sanitizeError(e && e.message)); }
  }
  // 根级 user-custom/ 与 archives/ 聚合 —— 单日 bundle 内的 user-custom/*.json 与
  // archives/*.zip 只对逐日包可还原；区间包从包根导入时（main.js _importDataFromDir 在包根
  // 读取 user-custom/ 与 archives/），需要根级副本才能完整还原用户自定义层与压缩归档。
  // month 级 zip 覆盖多日、user-custom 为 kind 级文件各日相同 —— 均按 basename 去重只拷一份。
  const _seenRangeRootFiles = new Set();
  for (let i = 0; i < dayKeys.length; i++) {
    const dk = dayKeys[i];
    const dayRoot = path.join(rootDir, dk);
    try {
      const ucDayDir = path.join(dayRoot, 'user-custom');
      // 递归聚合 user-custom/（含 pipes/ 等子目录）—— 与 exportDay 4b2 递归拷贝、backup-data
      // DATA_SIBLING_DIRS 覆盖一致；kind 级文件各日相同，按相对子路径去重只拷一份。
      const walk = async (dir, rel) => {
        let entries = [];
        try { entries = await fsp.readdir(dir); } catch (e) { return; }
        for (const e of entries) {
          const p = path.join(dir, e);
          const r = rel ? (rel + '/' + e) : e;
          let st = null;
          try { st = await fsp.stat(p); } catch (e2) { continue; }
          if (st.isDirectory()) { await walk(p, r); continue; }
          const dedupKey = 'uc:' + r;
          if (_seenRangeRootFiles.has(dedupKey)) continue;
          _seenRangeRootFiles.add(dedupKey);
          const ucRootDir = path.join(rootDir, 'user-custom');
          await fsp.mkdir(path.dirname(path.join(ucRootDir, r)), { recursive: true });
          await fsp.copyFile(p, path.join(ucRootDir, r));
          const ucStat = await fsp.stat(path.join(ucRootDir, r));
          files.push({ relative: 'user-custom/' + r, size: ucStat.size });
        }
      };
      await walk(ucDayDir, '');
    } catch (e) { /* 单日无 user-custom，忽略 */ }
    try {
      const archDayDir = path.join(dayRoot, 'archives');
      const archNames = await fsp.readdir(archDayDir);
      for (let ai = 0; ai < archNames.length; ai++) {
        const archName = archNames[ai];
        if (!/\.zip$/i.test(archName) || _seenRangeRootFiles.has('arc:' + archName)) continue;
        _seenRangeRootFiles.add('arc:' + archName);
        const archRootDir = path.join(rootDir, 'archives');
        await fsp.mkdir(archRootDir, { recursive: true });
        await fsp.copyFile(path.join(archDayDir, archName), path.join(archRootDir, archName));
        const archStat = await fsp.stat(path.join(archRootDir, archName));
        files.push({ relative: 'archives/' + archName, size: archStat.size });
      }
    } catch (e) { /* 单日无 archives，忽略 */ }
  }
  const agg = await _aggregateRange(fromDay, toDay);
  const sumMd = _renderRangeSummaryMd(effFrom, toDay, agg);
  await _atomicWriteText(path.join(rootDir, 'summary.md'), sumMd);
  files.push({ relative: 'summary.md', size: _strBytes(sumMd) });
  const manifest = { from: effFrom, to: toDay, generatedAt: Date.now(), dayCount: dayKeys.length, truncated: rangeInfo.truncated, masked: !_restoreRaw(opts), files: files.map(function (f) { return f.relative; }) };
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });
  return { rootDir: rootDir, files: files, truncated: rangeInfo.truncated };
}

// ── JSON 全量导出（与 services/importer.js 对称，可迁回） ──
// 产出 <dataRoot>/exports/<范围>/ 下的 full-export.json：
//   { format:'ssa-full-export', version:1, exportedAt, from, to,
//     days:{ '<dayKey>': { summaries, diary, manualNotes:{notes}, logDetail, imported:{entries} } } }
// 该结构正是 importer.js 的 app-json/full-export schema 检测目标 —— 迁入迁出对称。
// importer（services/importer.js）懒加载：缺失/损坏时 imported 部分降级为空，不阻断导出。

// 组装单日 full-export 的 days[dayKey] 块（全部容错：单数据源失败不回退中断）。
async function _buildJsonDayBlock(dayKey, opts) {
  const raw = _restoreRaw(opts);
  const block = {};
  try { const s = await S.loadSummaries(dayKey); if (Array.isArray(s)) block.summaries = raw ? s : _maskExportFields(PRIV.filterBlocksExcluded(s)); } catch (e) { console.warn('[export] json summaries failed for', dayKey, _sanitizeError(e && e.message)); }
  try { const d = await S.loadDiary(dayKey); if (d) block.diary = raw ? d : _maskExportFields(PRIV.filterExcluded(d)); } catch (e) { console.warn('[export] json diary failed for', dayKey, _sanitizeError(e && e.message)); }
  try { const n = await _loadManualNotes(dayKey); if (Array.isArray(n)) block.manualNotes = { notes: raw ? n : _maskExportFields(n) }; } catch (e) { console.warn('[export] json manualNotes failed for', dayKey, _sanitizeError(e && e.message)); }
  try { const l = await _loadDayLog(dayKey); if (l) block.logDetail = raw ? l : _maskExportFields(PRIV.filterLogExcluded(l)); } catch (e) { console.warn('[export] json logDetail failed for', dayKey, _sanitizeError(e && e.message)); }
  try {
    const imp = require('./importer');
    const entries = await imp.readImportedEntries(dayKey);
    if (Array.isArray(entries)) block.imported = { entries: raw ? entries : _maskExportFields(PRIV.filterBlocksExcluded(entries)) };
  } catch (e) { console.warn('[export] json imported failed for', dayKey, _sanitizeError(e && e.message)); }
  return block;
}

// 读取 user-custom 目录下全部 kind 级 .json 文件 → { '<rel>.json': <parsed> }（rel 为相对子路径，
// 递归覆盖子目录，如 'pipes/state.json'）。目录缺失 / 读取失败回退 {}，绝不 throw —— 与
// exportDay 4b2 的递归 user-custom 拷贝、importer restoreFullExport 的子路径写回对称，
// 使 pipes 插件定义/调度状态等嵌套文件随 full-export JSON 迁移不再静默丢弃。
async function _loadUserCustomMap() {
  const map = {};
  const base = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom');
  async function walk(dir, rel) {
    let names = [];
    try { names = await fsp.readdir(dir); } catch (e) { return; }
    for (const n of names) {
      const p = path.join(dir, n);
      const r = rel ? (rel + '/' + n) : n;
      let st = null;
      try { st = await fsp.stat(p); } catch (e) { continue; }
      if (st.isDirectory()) { await walk(p, r); continue; }
      if (!/\.json$/i.test(n)) continue;
      try { map[r] = JSON.parse(await fsp.readFile(p, 'utf-8')); } catch (e) { /* 单文件损坏/读取失败跳过，不阻断 */ }
    }
  }
  await walk(base, '');
  return map;
}

// 截图伴生镜像（exportJsonDay/exportJsonRange 复用 exportDay 步骤 5/5b 的备份形状镜像）：
// 把单日截图按 <packageRoot>/<yyyy-MM>/<yyyy-MM-dd_HH>/*.png 布局 + 同小时 data.json +
// 压缩归档 <packageRoot>/archives/ 拷入导出根 —— 使 full-export JSON 导出包可保留图像，
// 用户拿 JSON 当全量备份时不再静默丢失截图/压缩归档（screenshotsExcluded 如实标记）。
// 返回镜像成功的截图张数（压缩归档兜底计 1）；outFiles 存在时逐文件记录 {relative,size}。
// 隐私 gate：同小时 data.json 为未打码原始 OCR 记录，仅 rawRestore（无损导出）镜像进包，
// 共享导出（rawRestore=false）跳过 —— 与 exportDay 步骤 5-raw-b 同 gate；PNG/压缩归档不受限。
async function _mirrorJsonDayScreenshots(dayKey, packageRoot, outFiles, rawRestore) {
  let screenshotCount = 0;
  let bks = [];
  try { bks = await S.listBlockKeysForDate(dayKey); } catch (e) { bks = []; }
  const _seenHours = new Set();
  for (let i = 0; i < bks.length; i++) {
    let rec = null;
    try { rec = await S.collectBlockRecords(bks[i]); } catch (e) { rec = null; }
    if (!rec || !Array.isArray(rec.pngs)) continue;
    const mon = bks[i].slice(0, 7);
    const hour = bks[i].slice(0, 13);
    const hourKey = mon + '/' + hour;
    // 隐私 gate：data.json 为未打码原始 OCR 记录，共享导出（rawForRestore=false）若写入
    // 即绕过 P2 隐私打码层（与 exportDay 步骤 5-raw-b、records.json 同 gate）——仅 rawRestore
    // 无损导出携带；PNG 截图与压缩归档不受此 gate 约束（图像字节本就含画面，无打码层可绕）。
    if (rawRestore) {
      // 同小时多块共享同一 data.json 目标 —— 仅首个块镜像/入清单，避免重复 I/O 与清单重复条目
      if (!_seenHours.has(hourKey)) {
        _seenHours.add(hourKey);
        try {
          const recSrc = path.join(rec.dir, 'data.json');
          const recDstDir = path.join(packageRoot, mon, hour);
          await fsp.mkdir(recDstDir, { recursive: true });
          await fsp.copyFile(recSrc, path.join(recDstDir, 'data.json'));
          if (outFiles) {
            const recSt = await fsp.stat(path.join(recDstDir, 'data.json'));
            outFiles.push({ relative: hourKey + '/data.json', size: recSt.size });
          }
        } catch (e2r) { /* 单小时 data.json 失败不中断 */ }
      }
    }
    for (let j = 0; j < rec.pngs.length; j++) {
      try {
        const fname = rec.pngs[j];
        const src = path.join(rec.dir, fname);
        const mirDir = path.join(packageRoot, mon, hour);
        await fsp.mkdir(mirDir, { recursive: true });
        await fsp.copyFile(src, path.join(mirDir, fname));
        if (outFiles) {
          const mst = await fsp.stat(path.join(mirDir, fname));
          outFiles.push({ relative: mon + '/' + hour + '/' + fname, size: mst.size });
        }
        screenshotCount++;
      } catch (e2) { /* 单张失败不中断 */ }
    }
  }
  // 5b. 压缩归档兜底：compressed-only 日期（raw 目录已移除）的截图只存于归档 —— 一并镜像
  try {
    const compressedArchivePath = await S.findCompressedArchive(dayKey);
    if (compressedArchivePath) {
      const archBase = path.basename(compressedArchivePath);
      const archDir = path.join(packageRoot, 'archives');
      await fsp.mkdir(archDir, { recursive: true });
      const archDest = path.join(archDir, archBase);
      await fsp.copyFile(compressedArchivePath, archDest);
      if (outFiles) {
        const archStat = await fsp.stat(archDest);
        outFiles.push({ relative: 'archives/' + archBase, size: archStat.size });
      }
      if (screenshotCount === 0) screenshotCount = 1; // 归档已携带说明存在截图源
    }
  } catch (e) { /* 归档可选 */ }
  return screenshotCount;
}

// exportJsonDay(dayKey, opts) → 单日全量 JSON 导出；落盘 <exports>/<dayKey>/<dayKey>.full-export.json
// opts.rawForRestore=true 时 days 块写原始未打码数据（无损还原源）；缺省仍打码（共享导出）。
// opts.includeScreenshots=false 可显式关闭截图伴生镜像；缺省镜像当日截图 + 压缩归档到导出根。
async function exportJsonDay(dayKey, opts) {
  opts = opts || {};
  const rootDir = _exportRootFor(dayKey);
  await fsp.mkdir(rootDir, { recursive: true });
  const days = {};
  days[dayKey] = await _buildJsonDayBlock(dayKey, opts);
  const files = [];
  // 截图伴生镜像（复用 exportDay 步骤 5/5b 备份形状镜像）：JSON 文本本体不含截图字节，
  // 但导出根镜像当日截图 + 压缩归档 —— full-export 包图像完整，不再「只含文本、静默丢图」。
  let jsonShotCount = 0;
  if (opts.includeScreenshots !== false) {
    try {
      jsonShotCount = await _mirrorJsonDayScreenshots(dayKey, rootDir, files, _restoreRaw(opts));
    } catch (e) { console.warn('[export] exportJsonDay screenshots mirror failed', dayKey, _sanitizeError(e && e.message)); }
  }
  // masked 标记：缺省（非 rawForRestore）days 块经 _maskExportFields 打码，必须显式标记，
  // 供 restoreFullExport 识别「共享打码包」并在确认前拒绝还原，防止打码文本静默覆盖真实数据。
  const payload = {
    format: 'ssa-full-export', version: 1, exportedAt: Date.now(),
    from: dayKey, to: dayKey, days: days,
    screenshotsExcluded: !(jsonShotCount > 0),
    masked: !_restoreRaw(opts)
  };
  // 前置警告：JSON 文本不含截图/归档字节 —— 未伴生截图时随包写入，供 UI 在导出确认前
  // 明确提示用户另行保留目录/zip 备份（不再是还原后事后 imagesNotRestored 才发现缺口）。
  if (payload.screenshotsExcluded) {
    payload.warning = '此 JSON 备份不含截图与压缩归档；如需完整备份截图，请另行保留目录/zip 备份。';
  }
  // 顶层 userCustom：kind 级用户自定义文件（含 pipes/ 等子目录，_loadUserCustomMap 递归枚举），
  // 与 exportDay 的 user-custom/ 步骤同源 —— 使 full-export JSON 迁移与目录迁移对称，
  // restoreFullExport 据此写回 user-custom/（嵌套键按子路径建目录），避免迁回静默丢弃自定义数据。
  payload.userCustom = await _loadUserCustomMap();
  const rel = dayKey + '.full-export.json';
  await _atomicWriteJson(path.join(rootDir, rel), payload);
  const st = await fsp.stat(path.join(rootDir, rel));
  files.push({ relative: rel, size: st.size });
  return { rootDir: rootDir, files: files };
}

// exportJsonRange(fromDay, toDay, opts) → 区间全量 JSON 导出；落盘 <exports>/<from>_<to>/<from>_<to>.full-export.json
async function exportJsonRange(fromDay, toDay, opts) {
  opts = opts || {};
  // 区间归一：from>to 时先对调本地变量，使目录名/from-to 字段/文件名与 _rangeInfo 实际聚合的
  // 升序区间一致。
  if (String(fromDay) > String(toDay)) { const t = fromDay; fromDay = toDay; toDay = t; }
  // _rangeInfo 返回 {keys, truncated}：跨度 > MAX_RANGE_DAYS 时 keys 截断为最近 366 天且
  // truncated=true —— 直接硬性拒绝导出（绝不在 <from>_<to> 目录名下静默丢最旧数据，避免被误认为
  // 全量备份），须缩小区间分批导出。
  const rangeInfo = _rangeInfo(fromDay, toDay);
  if (rangeInfo.truncated) return { ok: false, reason: 'range_too_large', maxDays: MAX_RANGE_DAYS };
  const rootDir = path.join(_exportsDir(), fromDay + '_' + toDay);
  await fsp.mkdir(rootDir, { recursive: true });
  const dayKeys = rangeInfo.keys;
  // 区间被截断时（跨度 > MAX_RANGE_DAYS，keys 截为最近 366 天），实际导出从 keys[0] 起：
  // payload.from 须报告真实覆盖起点，不能写满请求区间（避免声称不存在的覆盖）。
  const effFrom = (rangeInfo.truncated && dayKeys.length) ? dayKeys[0] : fromDay;
  const days = {};
  for (let i = 0; i < dayKeys.length; i++) {
    try { days[dayKeys[i]] = await _buildJsonDayBlock(dayKeys[i], opts); }
    catch (e) { console.warn('[export] exportJsonRange day failed for', dayKeys[i], _sanitizeError(e && e.message)); }
  }
  const files = [];
  // 截图伴生镜像（复用 exportDay 步骤 5/5b 备份形状镜像）：逐日把截图 + 压缩归档镜像到
  // 导出根 —— JSON 区间包图像完整，可作全量备份；screenshotsExcluded 如实标记供还原端/UI 决策。
  let jsonShotCount = 0;
  if (opts.includeScreenshots !== false) {
    for (let i = 0; i < dayKeys.length; i++) {
      try { jsonShotCount += await _mirrorJsonDayScreenshots(dayKeys[i], rootDir, files, _restoreRaw(opts)); }
      catch (e) { console.warn('[export] exportJsonRange screenshots mirror failed for', dayKeys[i], _sanitizeError(e && e.message)); }
    }
  }
  // masked 标记：与 exportJsonDay 对称 —— 非 rawForRestore 时 days 块打码，供还原端识别拒绝。
  const payload = {
    format: 'ssa-full-export', version: 1, exportedAt: Date.now(),
    from: effFrom, to: toDay, days: days,
    screenshotsExcluded: !(jsonShotCount > 0),
    masked: !_restoreRaw(opts),
    truncated: rangeInfo.truncated
  };
  if (payload.screenshotsExcluded) {
    // 前置警告：JSON 文本不含截图/归档字节，供 UI 在导出确认前提示用户另行保留目录/zip 备份。
    payload.warning = '此 JSON 备份不含截图与压缩归档；如需完整备份截图，请另行保留目录/zip 备份。';
  }
  // 顶层 userCustom（含 pipes/ 等子目录，_loadUserCustomMap 递归枚举）—— 与 exportJsonDay 对称，
  // 供迁回完整还原 user-custom/（restoreFullExport 嵌套键按子路径写回）。
  payload.userCustom = await _loadUserCustomMap();
  const rel = fromDay + '_' + toDay + '.full-export.json';
  await _atomicWriteJson(path.join(rootDir, rel), payload);
  const st = await fsp.stat(path.join(rootDir, rel));
  files.push({ relative: rel, size: st.size });
  return { rootDir: rootDir, files: files, truncated: rangeInfo.truncated };
}

// ── 多维统计快照导出 (P2) ─────────────────────────────────────────────
// exportStatsSnapshot(opts) → Promise<{rootDir, files}>：
//   opts = { from, to, groupBy, filters, viewName }
// 复用 ANALYTICS.aggregateBy（多维聚合 + 60s 节流缓存，与统计面板同一数据管线），
// 产出 <exports>/stats-snapshot_<ts>/：
//   stats.json    — aggregateBy 全量结果（rows/totals/statsTotals/days/filters）
//   summary.md    — 聚合表格可读文本
//   manifest.json — { type:'stats-snapshot', version, generatedAt, from, to, groupBy,
//                     filters, viewName, dayCount, totalMinutes, files }
// 全部容错：aggregateBy 失败回退空聚合，导出仍成功；单文件失败不中断、绝不 throw。

// 多维统计快照的 summary.md：表格化 rows + 过滤条件说明（纯文本，无隐私敏感字段展开）。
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
  lines.push('> 由 ScreenshotAnalyzer 多维统计生成');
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
  try { analytics = require('./analytics'); } catch (e) { analytics = null; }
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

// ── Logseq 导出 (P3) ─────────────────────────────────────────────────
// 内容即文件：每日一页 journals/YYYY_MM_DD.md（Logseq 日记页命名，下划线分隔），
// 标题块带 #tag，含「概要」+「时间线」各时间段块级条目。仅借鉴 Logseq「内容即
// 文件 + 日记落盘」思路，不复制任何第三方/GPL/AGPL 代码。
//
// Logseq 兼容要点：整页为 bullet 列表（顶层 `- ` 一块、缩进 `  ` 为子块），
// 行内 #tag 即被 Logseq 识别；journals/ 子目录 = Logseq 日记页自动识别路径。
//
// 导出 API：
//   exportToLogseq(dayKey)          → Promise<{rootDir, files}>
//   exportRangeToLogseq(from, to)   → Promise<{rootDir, files}>
// 与既有导出一致，单日失败记录不中断、绝不 throw（容错铁律）。

// dayKey yyyy-MM-dd → Logseq 日记文件名 yyyy_MM_dd.md（去连字符，下划线命名）
function _logseqFileName(dayKey) {
  return String(dayKey || '').replace(/-/g, '_') + '.md';
}

// 段分类兜底：真实 log-details 的 section 含 dominantCategory，但 fallback 构造的
// section 仅含 dominantProject —— 从首个 bullet.category 回退，绝不 undefined。
function _secCategory(sec) {
  const bullets = Array.isArray(sec && sec.bullets) ? sec.bullets : [];
  for (let i = 0; i < bullets.length; i++) {
    const c = bullets[i] && bullets[i].category;
    if (typeof c === 'string' && c) return c;
  }
  return '';
}

// OCR 精简输出（Logseq 页不宜过载）：去重 + 每条 ≤200 字符 + 每 bullet 至多 3 条。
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

// 单日 Logseq 页渲染：log（已打码/P2 剔除）→ 概要 + 时间线块级条目；
// diary（日记概要/待办/高光）与 manualNotes（手动补记）可选并入；无数据输出占位块。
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

// 写单日 Logseq 日记页到 journalsDir，返回 {relative, size}（全容错，绝不 throw）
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

// exportToLogseq(dayKey) → 单日 Logseq 日记页 → <exports>/logseq_<dayKey>/journals/YYYY_MM_DD.md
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

// exportRangeToLogseq(from, to) → 区间多日 Logseq 日记页 + README.md 索引
// → <exports>/logseq_<from>_<to>/journals/（每日一页，可直接拷入 Logseq 图谱 journals/）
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
    '- 由 ScreenshotAnalyzer 生成 · ' + new Date().toLocaleString()
  ].join('\n');
  await _atomicWriteText(path.join(rootDir, 'README.md'), readme);
  files.push({ relative: 'README.md', size: _strBytes(readme) });
  const manifest = { format: 'logseq', from: from, to: to, generatedAt: Date.now(), dayCount: dayKeys.length, exportedDays: okCount, files: files.map(function (f) { return f.relative; }) };
  await _atomicWriteJson(path.join(rootDir, 'manifest.json'), manifest);
  files.push({ relative: 'manifest.json', size: _jsonBytes(manifest) });
  return { rootDir: rootDir, files: files };
}

module.exports = { exportMarkdownDay, buildDayHTML, exportDay, exportRange, exportJsonDay, exportJsonRange, exportStatsSnapshot, exportToLogseq, exportRangeToLogseq };
