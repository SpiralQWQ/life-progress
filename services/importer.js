// importer.js — 外部导入 + 迁入迁出 (P1)
//
// 能力：
//   ① 格式探测器：按扩展名 + 内容特征试解析 —— 本项目 JSON（summaries/diaries/log-details/
//      manual-notes schema 检测）、通用 JSON、Markdown（# + 时间线）、CSV（表头映射）、
//      纯文本时间戳；多解析器给置信度，取最高者。
//   ② 统一中间模型：{ date, timeRange, project, category, description, tags, content }
//   ③ 字段名模糊映射：时间→time/start/date 等；项目→project/activity/app；描述→description/content/text/body 等。
//   ④ LLM 语义兜底：置信度低或解析失败 → 调既有 glm 管线提取结构化条目。
//   ⑤ merge-preserve 合并：按 dayKey 分组，时间冲突保留已有 + 追加新条目，绝不覆盖。
//   ⑥ 截图导入：文件选择 → 复制进 C.ROOT 按 日期/小时 分目录（命名 yyyy-MM-dd_HH-MM-SS.png）。
//
// 落盘：<dataRoot>/imported/<dayKey>.json = { entries:[...] }（目录 = path.join(C.LOG_DETAIL_DIR, '..', 'imported')，
//       与 manual-notes 同级；dataRoot 运行时切换后自动跟随，因此路径实时求值、不缓存）。
//
// 容错铁律：所有读取缺失 / JSON 损坏 / 结构不符一律回退空结构，绝不 throw、绝不影响主流程。
//
// 契约（对应 preload.js 的 import-logs / import-screenshots / list-import-formats /
//       imported-list / imported-dates IPC）：
//   listImportFormats()          → [{id, name, ext, desc}]
//   importLogsFromFile(filePath) → Promise<{ok, format, confidence, usedLLM, entries, added, skipped, days}>
//   importText(filePath, text)   → Promise<同上>
//   importScreenshots(srcPaths)  → Promise<{ok, copied, skipped, failed, days}>
//   readImportedEntries(dayKey)  → Promise<[entry]>
//   listImportedDates()          → Promise<[dayKey]>
//   mergePreserve(entries)       → Promise<{added, skipped, days}>

var path = require('path');
var fs = require('fs');
var fsp = fs.promises;
var C = require('../config');
var helpers = require('./helpers');
var DIRENC = require('./dirEncrypt'); // 目录级可选 AES-GCM 加密（P3）：diary/logDetail 还原走透明加解密
var du = require('./date-utils-shared');
var zeroPad2 = du.zeroPad2;

// ── LLM 兜底（懒加载）：缺失/损坏时降级为空数组，不阻断模块加载 ──
var GLM = null;
try { GLM = require('../glm'); } catch (e) { GLM = null; }

var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// 支持的外部导入格式清单
var FORMATS = [
  { id: 'app-json',     name: '本项目 JSON（summaries/diary/log-details/manual-notes/full-export）', ext: 'json', desc: '识别本项目 schema，迁回既有数据' },
  { id: 'generic-json', name: '通用 JSON（数组/对象，字段名模糊映射）', ext: 'json', desc: 'time/start/project/description 等自动识别' },
  { id: 'markdown',     name: 'Markdown（# 日期标题 + HH:mm 时间线）', ext: 'md',  desc: '# 2026-07-28 后接 - 20:30-21:00 描述' },
  { id: 'csv',          name: 'CSV/TSV（表头映射）', ext: 'csv', desc: 'date/start/end/project/description 列映射' },
  { id: 'plain-text',   name: '纯文本时间戳', ext: 'txt', desc: 'YYYY-MM-DD HH:mm 描述 或 HH:mm-HH:mm 描述' }
];

// 字段别名表：canonical → 候选字段名（中文/英文/下划线/驼峰变体）
var FIELD_ALIASES = {
  date: ['date', 'day', 'dayKey', 'day_key', 'start_date', 'datetime', '时间', '日期'],
  start: ['start', 'startTime', 'start_time', 'begin', 'from', '开始', '起'],
  end: ['end', 'endTime', 'end_time', 'to', 'until', '结束', '止'],
  timeRange: ['timeRange', 'time_range', 'range', 'duration', '时段', '起止'],
  project: ['project', 'activity', 'app', 'task', 'client', '项目', '活动', '应用'],
  category: ['category', 'cat', 'type', 'kind', '分类', '类别'],
  description: ['description', 'desc', 'note', 'notes', 'summary', 'what', 'body', 'text', '描述', '备注', '说明', '摘要', '内容'],
  content: ['content', 'text', 'body', 'full', 'detail', 'raw', '正文', '全文', '详情'],
  tags: ['tags', 'tag', 'labels', 'label', '标签']
};

// ── 基础工具 ──

function str(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return '';
}

function pickField(obj, aliases) {
  if (!obj || typeof obj !== 'object') return '';
  for (var i = 0; i < aliases.length; i++) {
    var v = obj[aliases[i]];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}

// 日期归一化：接受 YYYY-MM-DD / YYYY/M/D / YYYY.MM.DD / YYYY年M月D日 / epoch ms / ISO → 'YYYY-MM-DD'
function normDate(v) {
  if (typeof v === 'number' && isFinite(v) && v > 0) {
    // 窗口化启发式区分 epoch 秒/毫秒：v >= 1e11 视为毫秒（覆盖 1973 年后的 ms 时间戳，
    // 含 2001-09-09 前 ~9.78e11 的 ms 戳），v < 1e11 视为秒。
    var d0 = new Date(v >= 1e11 ? v : v * 1000);
    if (isNaN(d0.getTime())) return '';
    // 秒解析出现 year>2100（说明原值可能是 ms 被当秒乘 1000）时按 ms 重解析兜底。
    // v<1e11 在此恒真（秒分支入口已保证），仅用于明确「只对秒分支考虑重解析」——
    // 原 v<1e12 是死条件（读者会误以为有保护）。重解析接受条件：按 ms 解析年份落在
    // [1970,2100]。固有歧义：真实秒戳落在 [~4.1e9,1e11)（年份 2100+）会与 1970-1973 的
    // ms 戳无法区分，按 ms 解读（真实现代数据不受影响，秒戳 ≤1.8e9/2027 年）。
    if (d0.getFullYear() > 2100 && v < 1e11) {
      var d1 = new Date(v);
      if (!isNaN(d1.getTime()) && d1.getFullYear() >= 1970 && d1.getFullYear() <= 2100) d0 = d1;
    }
    return d0.getFullYear() + '-' + zeroPad2(d0.getMonth() + 1) + '-' + zeroPad2(d0.getDate());
  }
  var s = str(v).trim();
  if (!s) return '';
  var m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return m[1] + '-' + zeroPad2(Number(m[2])) + '-' + zeroPad2(Number(m[3]));
  m = /^(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(s);
  if (m) return m[1] + '-' + zeroPad2(Number(m[2])) + '-' + zeroPad2(Number(m[3]));
  return '';
}

// 时间归一化：'H:mm' / 'HH:mm' / 'HH:mm:ss' → 'HH:mm'
function normTime(v) {
  var s = str(v).trim();
  if (!s) return '';
  var m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (m) {
    var h = Number(m[1]), mi = Number(m[2]);
    if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return zeroPad2(h) + ':' + zeroPad2(mi);
  }
  return '';
}

// 时间范围归一化：'HH:mm-HH:mm' / 'HH:mm~HH:mm' / 'HH:mm 至 HH:mm' / 单时间
function normTimeRange(v) {
  var s = str(v).trim();
  if (!s) return '';
  var m = /^(\d{1,2}:\d{2})\s*[-~—至]\s*(\d{1,2}:\d{2})/.exec(s);
  if (m) {
    var a = normTime(m[1]), b = normTime(m[2]);
    if (a && b) return a + '-' + b;
  }
  return normTime(s);
}

function tagsOf(v) {
  if (Array.isArray(v)) return v.map(str).map(function (t) { return t.trim(); }).filter(Boolean);
  var s = str(v).trim();
  if (!s) return [];
  return s.split(/[,，;\s#]+/).map(function (t) { return t.trim(); }).filter(Boolean);
}

// 文件名中提取 dayKey（如 '2026-07-28.json'）
function dayKeyFromPath(filePath) {
  var base = path.basename(String(filePath || ''));
  var m = /^(\d{4}-\d{2}-\d{2})/.exec(base);
  return m ? m[1] : '';
}

// ── 统一中间模型 ──
// 从任意对象构造 {date, timeRange, project, category, description, tags, content}
function toEntry(o, defaultDate) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  var date = normDate(pickField(o, FIELD_ALIASES.date)) || normDate(defaultDate) || '';
  var start = normTime(pickField(o, FIELD_ALIASES.start));
  var end = normTime(pickField(o, FIELD_ALIASES.end));
  var timeRange = normTimeRange(pickField(o, FIELD_ALIASES.timeRange));
  if (!timeRange && start) timeRange = end ? start + '-' + end : start;
  var project = str(pickField(o, FIELD_ALIASES.project));
  var category = str(pickField(o, FIELD_ALIASES.category));
  var description = str(pickField(o, FIELD_ALIASES.description));
  var content = str(pickField(o, FIELD_ALIASES.content));
  var tags = tagsOf(pickField(o, FIELD_ALIASES.tags));
  if (!date && !timeRange && !project && !description && !content) return null;
  return { date: date, timeRange: timeRange, project: project, category: category, description: description, tags: tags, content: content };
}

// 本项目 schema 转换
function fromSummary(s, dk) {
  if (!s || typeof s !== 'object') return null;
  var block = typeof s.block === 'string' ? s.block : '';
  var date = dk || (block ? block.slice(0, 10) : normDate(s.timeRange || ''));
  return {
    date: date,
    timeRange: typeof s.timeRange === 'string' ? s.timeRange : '',
    project: str(s.project),
    category: str(s.category),
    description: str(s.description),
    tags: Array.isArray(s.tags) ? s.tags.map(str) : [],
    content: str(s.description)
  };
}

function fromManualNote(n, dk) {
  if (!n || typeof n !== 'object') return null;
  var start = str(n.start), end = str(n.end);
  return {
    date: dk || '',
    timeRange: start ? (end ? start + '-' + end : start) : '',
    project: str(n.title),
    category: '',
    description: str(n.title),
    tags: [],
    content: str(n.content)
  };
}

function fromDiary(d, dk) {
  if (!d || typeof d !== 'object') return null;
  var summary = str(d.summary || d.description);
  return {
    date: dk || normDate(d.date || ''),
    timeRange: '',
    project: str(d.project),
    category: str(d.category),
    description: summary,
    tags: Array.isArray(d.tags) ? d.tags.map(str) : [],
    content: summary
  };
}

function fromLogDetail(l, dk) {
  var out = [];
  if (!l || typeof l !== 'object') return out;
  var date = dk || normDate(l.date || '');
  var sections = Array.isArray(l.sections) ? l.sections : [];
  for (var i = 0; i < sections.length; i++) {
    var sec = sections[i];
    if (!sec || typeof sec !== 'object') continue;
    var bullets = Array.isArray(sec.bullets) ? sec.bullets : [];
    for (var j = 0; j < bullets.length; j++) {
      var b = bullets[j];
      if (!b || typeof b !== 'object') continue;
      var start = str(b.start), end = str(b.end);
      out.push({
        date: date,
        timeRange: start ? (end ? start + '-' + end : start) : '',
        project: str(b.project) || str(sec.project),
        category: str(b.category) || str(sec.category),
        description: str(b.description) || str(b.content) || str(sec.title),
        tags: Array.isArray(b.tags) ? b.tags.map(str) : [],
        content: str(b.content)
      });
    }
  }
  return out;
}

function fromImported(e, dk) {
  if (!e || typeof e !== 'object') return null;
  return {
    date: dk || normDate(e.date || ''),
    timeRange: str(e.timeRange),
    project: str(e.project),
    category: str(e.category),
    description: str(e.description),
    tags: Array.isArray(e.tags) ? e.tags.map(str) : [],
    content: str(e.content)
  };
}

// ── ① 格式探测器：各解析器给 {format, confidence, entries} 或 null ──

// 本项目 JSON（含 full-export 全量导出）
function tryAppJson(text, filePath) {
  var obj = null;
  try { obj = JSON.parse(text); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object') return null;
  var out = [];
  // full-export：{format:'ssa-full-export', days:{dayKey:{...}}}
  if (obj.format === 'ssa-full-export' && obj.days && typeof obj.days === 'object') {
    var dayKeys = Object.keys(obj.days);
    var hasRestore = false;
    var restoreDays = {};
    for (var di = 0; di < dayKeys.length; di++) {
      var dk = dayKeys[di];
      // 防路径逃逸：dayKey 来自外部导出文件，仅接受 YYYY-MM-DD（不含路径分隔符/..），
      // 非法 key 跳过，防止后续 path.join(<dir>, dk + '.json') 逃出数据目录
      if (typeof dk !== 'string' || !DATE_RE.test(dk)) continue;
      var d = obj.days[dk];
      if (!d || typeof d !== 'object') continue;
      var impArr = Array.isArray(d.imported) ? d.imported : (d.imported && Array.isArray(d.imported.entries) ? d.imported.entries : null);
      if (impArr) for (var ii = 0; ii < impArr.length; ii++) { var ue = fromImported(impArr[ii], dk); if (ue) out.push(ue); }
      if (Array.isArray(d.summaries)) for (var si = 0; si < d.summaries.length; si++) { var us = fromSummary(d.summaries[si], dk); if (us) out.push(us); }
      if (d.diary && typeof d.diary === 'object') { var ud = fromDiary(d.diary, dk); if (ud) out.push(ud); }
      if (d.manualNotes && typeof d.manualNotes === 'object' && Array.isArray(d.manualNotes.notes)) {
        for (var ni = 0; ni < d.manualNotes.notes.length; ni++) { var un = fromManualNote(d.manualNotes.notes[ni], dk); if (un) out.push(un); }
      }
      if (d.logDetail && typeof d.logDetail === 'object') { var ls = fromLogDetail(d.logDetail, dk); out = out.concat(ls); }
      // full-export 恢复模式：保留各原生 store 的原始结构（避免扁平化丢失
      // diary 的 top3/highlights/todos/suggestions/tips 与 logDetail 的
      // overview/section totalMinutes/userNotes/tags），importText 命中 restore
      // 时走 restoreFullExport 精确还原，扁平 mergePreserve 仅供通用/markdown/csv/text。
      var restored = {};
      if (Array.isArray(d.summaries)) { restored.summaries = d.summaries; hasRestore = true; }
      if (d.diary && typeof d.diary === 'object') { restored.diary = d.diary; hasRestore = true; }
      if (d.logDetail && typeof d.logDetail === 'object') { restored.logDetail = d.logDetail; hasRestore = true; }
      if (d.manualNotes && typeof d.manualNotes === 'object' && Array.isArray(d.manualNotes.notes)) { restored.manualNotes = d.manualNotes.notes; hasRestore = true; }
      if (impArr) { restored.imported = impArr; hasRestore = true; }
      if (Object.keys(restored).length) restoreDays[dk] = restored;
    }
    if (out.length || hasRestore) {
      var restore = hasRestore ? { days: restoreDays } : undefined;
      // masked 标记：导出端 payload.masked=true（共享打码包，PII 已 *** 打码）必须透传到
      // restore，restoreFullExport 才能据此在显式确认前拒绝还原，防止打码文本静默覆盖真实数据。
      if (restore && obj.masked === true) restore.masked = true;
      // 截图伴生标记：导出端 payload.screenshotsExcluded（JSON 文本本体不含截图字节/压缩归档，
      // 是否伴生截图镜像由 _mirrorJsonDayScreenshots 结果如实标记）必须透传到 restore，
      // restoreFullExport 才能据此如实上报 imagesNotRestored/screenshotsExcluded —— 有伴生截图
      // 时不再误报「全部图片丢失」，确实未伴生时才提示另行保留目录/zip 备份。
      if (restore && typeof obj.screenshotsExcluded === 'boolean') restore.screenshotsExcluded = obj.screenshotsExcluded;
      // 顶层 userCustom（kind 级用户自定义文件，由 exportJsonDay/exportJsonRange 写入 full-export）：
      // 透传给 restoreFullExport，使 JSON 迁回对称还原 user-custom/ 目录，不静默丢弃。
      if (restore && obj.userCustom && typeof obj.userCustom === 'object' && !Array.isArray(obj.userCustom)) {
        restore.userCustom = obj.userCustom;
      }
      return { format: 'app-json', confidence: 0.98, entries: out, restore: restore };
    }
    return null;
  }
  // summaries 数组
  if (Array.isArray(obj)) {
    if (obj.length && obj[0] && typeof obj[0].block === 'string') {
      for (var i = 0; i < obj.length; i++) { var u = fromSummary(obj[i], ''); if (u) out.push(u); }
      if (out.length) return { format: 'app-json', confidence: 0.95, entries: out };
    }
    return null;
  }
  if (typeof obj === 'object') {
    // manual-notes：{notes:[...]}
    if (Array.isArray(obj.notes)) {
      var dk0 = dayKeyFromPath(filePath);
      for (var i2 = 0; i2 < obj.notes.length; i2++) { var u2 = fromManualNote(obj.notes[i2], dk0); if (u2) out.push(u2); }
      if (out.length) return { format: 'app-json', confidence: 0.95, entries: out };
    }
    // log-details：{date, sections:[...]}
    if (typeof obj.date === 'string' && Array.isArray(obj.sections)) {
      var ls2 = fromLogDetail(obj);
      if (ls2.length) return { format: 'app-json', confidence: 0.95, entries: ls2 };
    }
    // diary：{date, summary/project}
    if (typeof obj.date === 'string' && (typeof obj.summary === 'string' || typeof obj.project === 'string')) {
      var ud2 = fromDiary(obj);
      if (ud2) return { format: 'app-json', confidence: 0.9, entries: [ud2] };
    }
  }
  return null;
}

// 通用 JSON：数组或对象内首个数组
function tryGenericJson(text) {
  var obj = null;
  try { obj = JSON.parse(text); } catch (e) { return null; }
  var arr = Array.isArray(obj) ? obj : null;
  if (!arr && obj && typeof obj === 'object') {
    for (var k in obj) { if (Array.isArray(obj[k])) { arr = obj[k]; break; } }
  }
  if (!arr || !arr.length) return null;
  var out = [];
  for (var i = 0; i < arr.length; i++) {
    var u = toEntry(arr[i], '');
    if (u) out.push(u);
  }
  if (!out.length) return null;
  return { format: 'generic-json', confidence: 0.7, entries: out };
}

// Markdown：# 日期标题 + HH:mm 时间线
function tryMarkdown(text, filePath) {
  var lines = String(text).split(/\r?\n/);
  var curDate = dayKeyFromPath(filePath);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    var m = /^#{1,4}\s+(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/.exec(line);
    if (m) { curDate = normDate(m[1]) || curDate; continue; }
    m = /^[-*•]\s*(\d{1,2}:\d{2})\s*[-~—]\s*(\d{1,2}:\d{2})\s+(.*)$/.exec(line);
    if (m) {
      var a = normTime(m[1]), b = normTime(m[2]);
      if (a && b) {
        var desc = m[3].trim();
        out.push({ date: curDate, timeRange: a + '-' + b, project: '', category: '', description: desc, tags: [], content: desc });
        continue;
      }
    }
    m = /^[-*•]\s*(\d{1,2}:\d{2})\s+(.*)$/.exec(line);
    if (m) {
      var a2 = normTime(m[1]);
      if (a2) {
        var desc2 = m[2].trim();
        out.push({ date: curDate, timeRange: a2, project: '', category: '', description: desc2, tags: [], content: desc2 });
      }
    }
  }
  if (!out.length) return null;
  return { format: 'markdown', confidence: curDate ? 0.75 : 0.55, entries: out };
}

// CSV/TSV：表头映射
function splitCsvLine(line) {
  var out = [];
  var cur = '';
  var inQ = false;
  for (var i = 0; i < line.length; i++) {
    var ch = line[i];
    if (inQ) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',' || ch === '\t') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function mapHeaderField(h) {
  var key = str(h).trim().toLowerCase().replace(/[\s_\-]+/g, '');
  for (var canonical in FIELD_ALIASES) {
    var aliases = FIELD_ALIASES[canonical];
    for (var i = 0; i < aliases.length; i++) {
      if (String(aliases[i]).toLowerCase().replace(/[\s_\-]+/g, '') === key) return canonical;
    }
  }
  return '';
}

function tryCsv(text, filePath) {
  var lines = String(text).split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
  if (lines.length < 2) return null;
  var header = splitCsvLine(lines[0]);
  var colMap = {};
  for (var i = 0; i < header.length; i++) {
    var f = mapHeaderField(header[i]);
    if (f && !(f in colMap)) colMap[f] = i;
  }
  if (!Object.keys(colMap).length) return null;
  var dk = dayKeyFromPath(filePath);
  var out = [];
  for (var r = 1; r < lines.length; r++) {
    var cells = splitCsvLine(lines[r]);
    var o = {};
    for (var f2 in colMap) { var idx = colMap[f2]; if (idx < cells.length) o[f2] = cells[idx]; }
    var u = toEntry(o, dk);
    if (u) out.push(u);
  }
  if (!out.length) return null;
  return { format: 'csv', confidence: 0.75, entries: out };
}

// 纯文本时间戳
function tryPlainText(text, filePath) {
  var lines = String(text).split(/\r?\n/);
  var curDate = dayKeyFromPath(filePath);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    var m = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})[\sT]+(\d{1,2}:\d{2})\s*[-~—]\s*(\d{1,2}:\d{2})\s+(.*)$/.exec(line);
    if (m) {
      curDate = normDate(m[1]) || curDate;
      var a = normTime(m[2]), b = normTime(m[3]);
      if (a && b) {
        var desc = m[4].trim();
        out.push({ date: curDate, timeRange: a + '-' + b, project: '', category: '', description: desc, tags: [], content: desc });
        continue;
      }
    }
    m = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})[\sT]+(\d{1,2}:\d{2})\s+(.*)$/.exec(line);
    if (m) {
      curDate = normDate(m[1]) || curDate;
      var a2 = normTime(m[2]);
      if (a2) {
        var desc2 = m[3].trim();
        out.push({ date: curDate, timeRange: a2, project: '', category: '', description: desc2, tags: [], content: desc2 });
        continue;
      }
    }
    m = /^(\d{1,2}:\d{2})\s*[-~—]\s*(\d{1,2}:\d{2})\s+(.*)$/.exec(line);
    if (m && curDate) {
      var a3 = normTime(m[1]), b3 = normTime(m[2]);
      if (a3 && b3) {
        var desc3 = m[3].trim();
        out.push({ date: curDate, timeRange: a3 + '-' + b3, project: '', category: '', description: desc3, tags: [], content: desc3 });
      }
    }
  }
  if (!out.length) return null;
  return { format: 'plain-text', confidence: curDate ? 0.65 : 0.45, entries: out };
}

// 探测：取置信度最高者（扩展名偏置）
function detectFormat(filePath, text) {
  var ext = (typeof filePath === 'string' ? path.extname(filePath) : '').toLowerCase();
  var cands = [];
  var r;
  r = tryAppJson(text, filePath); if (r) cands.push(r);
  r = tryGenericJson(text); if (r) cands.push(r);
  r = tryMarkdown(text, filePath); if (r) cands.push(r);
  r = tryCsv(text, filePath); if (r) cands.push(r);
  r = tryPlainText(text, filePath); if (r) cands.push(r);
  for (var i = 0; i < cands.length; i++) {
    var f = cands[i].format;
    if (ext === '.json' && (f === 'app-json' || f === 'generic-json')) cands[i].confidence += 0.05;
    if (ext === '.md' && f === 'markdown') cands[i].confidence += 0.08;
    if ((ext === '.csv' || ext === '.tsv') && f === 'csv') cands[i].confidence += 0.08;
    if (ext === '.txt' && f === 'plain-text') cands[i].confidence += 0.05;
  }
  cands.sort(function (a, b) { return b.confidence - a.confidence; });
  return cands.length ? cands[0] : { format: 'unknown', confidence: 0, entries: [] };
}

// ── ④ LLM 语义兜底 ──
function extractJsonArray(raw) {
  var s = String(raw).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { var v = JSON.parse(s); if (Array.isArray(v)) return v; } catch (e) {}
  var start = s.indexOf('[');
  var end = s.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try { var v2 = JSON.parse(s.slice(start, end + 1)); if (Array.isArray(v2)) return v2; } catch (e2) {}
  }
  return [];
}

var LLM_EXTRACT_MAX_ENTRIES = 500; // LLM 兜底单次解析条数上限：防异常超长响应撑爆后续合并/写盘

async function llmExtract(text) {
  if (!GLM || typeof GLM.glmText !== 'function') return [];
  var prompt = '请将下面的文本解析为 JSON 数组，数组每个元素是一个活动条目，字段：date(YYYY-MM-DD)、timeRange(HH:mm-HH:mm 或空)、project(项目/活动名)、category(分类)、description(描述)、tags(字符串数组)、content(完整原文)。无法确定的时间字段用空字符串。只输出 JSON 数组，不要其它文字。\n\n' + String(text).slice(0, 6000);
  try {
    var raw = await GLM.glmText(prompt, 2);
    // 防御：glmText 契约返回 string，但未来实现/异常路径可能返回对象等——统一归一为字符串，
    // 避免 extractJsonArray 对非字符串输入产生不可预期行为后仍继续
    if (raw === undefined || raw === null) return [];
    if (typeof raw !== 'string') raw = String(raw);
    if (!raw) return [];
    var arr = extractJsonArray(raw);
    var out = [];
    var cap = Math.min(LLM_EXTRACT_MAX_ENTRIES, Array.isArray(arr) ? arr.length : 0);
    for (var i = 0; i < cap; i++) {
      var u = toEntry(arr[i], '');
      if (u) out.push(u);
    }
    return out;
  } catch (e) {
    console.error('[importer] LLM fallback failed:', helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return [];
  }
}

// ── ⑤ merge-preserve 合并（落盘 imported/<dayKey>.json）──
function importedDir() { return path.join(C.LOG_DETAIL_DIR, '..', 'imported'); }

function fingerprint(e) {
  // 去重指纹 tags 规范化：字符串化 + 去重 + 空串剔除 + 排序。同一逻辑条目从不同来源导入、
  // tags 顺序/重复不同时仍归为同一指纹，保证 merge-preserve 幂等去重不被 tag 顺序破坏。
  var tags = Array.isArray(e.tags) ? e.tags.map(function (t) { return str(t); }) : [];
  var tagList = [];
  for (var ti = 0; ti < tags.length; ti++) {
    var tt = tags[ti].trim();
    if (tt && tagList.indexOf(tt) === -1) tagList.push(tt);
  }
  tagList.sort();
  // 去重指纹 = 6 字段全量（date|timeRange|project|description|content|tags）。用 JSON 序列化而非
  // 定界符拼接：content/description/tags 可能含 '|' 或 ','（tags 直接来自 app-json 既有数据时未经过
  // tagsOf 拆分，可含逗号），拼接会把不同组合碰撞成同一串导致静默丢条目。指纹每次 merge 现算不落盘，
  // 更换编码格式无迁移负担。
  return JSON.stringify([e.date || '', e.timeRange || '', e.project || '', e.description || '', e.content || '', tagList]);
}

async function readImportedEntries(dayKey) {
  // 防路径逃逸：dayKey 可能来自外部/未来调用方，仅接受 YYYY-MM-DD；
  // 非法 key 直接返回空数组，防止 path.join(importedDir(), dayKey + '.json') 逃出 imported 目录
  if (typeof dayKey !== 'string' || !DATE_RE.test(dayKey)) return [];
  var p = path.join(importedDir(), dayKey + '.json');
  try {
    var raw = await fsp.readFile(p, 'utf-8');
    var obj = JSON.parse(raw);
    return (obj && Array.isArray(obj.entries)) ? obj.entries : [];
  } catch (e) { return []; }
}

async function listImportedDates() {
  try {
    var files = await fsp.readdir(importedDir());
    return files.filter(function (f) { return f.endsWith('.json') && DATE_RE.test(f.slice(0, 10)); })
      .map(function (f) { return f.slice(0, 10); }).sort();
  } catch (e) { return []; }
}

async function mergePreserve(entries) {
  var result = { added: 0, skipped: 0, days: [] };
  if (!Array.isArray(entries) || !entries.length) return result;
  var byDay = {};
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    var dk = e && e.date ? String(e.date) : '';
    if (!DATE_RE.test(dk)) continue;
    (byDay[dk] = byDay[dk] || []).push(e);
  }
  var dayKeys = Object.keys(byDay).sort();
  for (var d = 0; d < dayKeys.length; d++) {
    var dayKey = dayKeys[d];
    // 以 imported/<dayKey>.json 为锁键串行化 read-modify-write：并发导入同一 dayKey 时，
    // 防止两个请求都读到旧态、后写 rename 静默覆盖前写（丢失已导入条目）。
    var p = path.join(importedDir(), dayKey + '.json');
    var dayAdded = 0;
    await helpers.withFileLock(p, async function () {
      var existing = await readImportedEntries(dayKey);
      var seen = new Set(existing.map(fingerprint));
      var toAdd = [];
      for (var j = 0; j < byDay[dayKey].length; j++) {
        var entry = byDay[dayKey][j];
        var fp = fingerprint(entry);
        if (seen.has(fp)) { result.skipped++; continue; }
        seen.add(fp);
        var clean = {
          date: entry.date,
          timeRange: entry.timeRange || '',
          project: entry.project || '',
          category: entry.category || '',
          description: entry.description || '',
          tags: Array.isArray(entry.tags) ? entry.tags : [],
          content: entry.content || '',
          importedAt: Date.now()
        };
        toAdd.push(clean);
      }
      if (toAdd.length) {
        var dir = importedDir();
        await fsp.mkdir(dir, { recursive: true });
        await helpers._atomicWriteJson(p, { entries: existing.concat(toAdd) });
        result.added += toAdd.length;
        dayAdded = toAdd.length;
      }
    });
    result.days.push({ dayKey: dayKey, added: dayAdded });
  }
  return result;
}

// ── 全量导出恢复（迁入迁出对称）：full-export JSON → 原生 store 精确还原 ──
// restore = { days: { '<dayKey>': { summaries, diary, logDetail, manualNotes, imported } } }，
// 由 tryAppJson 的 full-export 分支收集（原始结构，未扁平化）。
function manualNotesDir() { return path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes'); }

// ── 全量还原写保护 ──
// 目标：restoreFullExport 逐 store 覆盖前先比较「目标文件的最新修改时间戳」与快照；
// 目标更新则跳过（绝不静默丢弃较新的本地数据），否则原子写入。逐日返回
// { existing, overwritten, skipped } 供 main.js 呈现冲突，而非无声替换较新数据。
// 时间戳口径：summaries=各块 summarizedAt 最大值；diary=latestSummarizedAt||generatedAt；
// logDetail=updatedAt||generatedAt；manualNotes=各条 createdAt 最大值。
function _storeLatestAt(kind, val) {
  var t = 0;
  try {
    if (kind === 'summaries') {
      if (Array.isArray(val)) {
        for (var si = 0; si < val.length; si++) {
          var sAt = (val[si] && typeof val[si].summarizedAt === 'number') ? val[si].summarizedAt : 0;
          if (sAt > t) t = sAt;
        }
      }
    } else if (kind === 'diary') {
      if (val && typeof val === 'object') t = Number(val.latestSummarizedAt) || Number(val.generatedAt) || 0;
    } else if (kind === 'logDetail') {
      if (val && typeof val === 'object') t = Number(val.updatedAt) || Number(val.generatedAt) || 0;
    } else if (kind === 'manualNotes') {
      var arr = Array.isArray(val) ? val : (val && Array.isArray(val.notes) ? val.notes : null);
      if (arr) {
        for (var mi = 0; mi < arr.length; mi++) {
          var nAt = Number(arr[mi] && arr[mi].createdAt) || 0;
          if (nAt > t) t = nAt;
        }
      }
    }
  } catch (e) { t = 0; }
  return t;
}

// 带写保护的原子还原：目标缺失/损坏按「无已有数据」处理（时间戳 0，容错铁律）。
// useDirenc=true（diary/logDetail，DIRENC 加密目标目录）：既有时间戳探测走 DIRENC.readJson
// 解密读，写盘走 DIRENC.atomicWriteJson 加密落盘 —— dirEncrypt 启用+解锁时还原文件保持加密态，
// 启用+锁定（只读）时拒绝写入并视为 skipped，绝不把明文写进加密目录。
async function _restoreStoreWithGuard(kind, filePath, snapshotVal, counts, useDirenc) {
  var existingTs = 0;
  var hadExisting = false;
  try {
    if (useDirenc) {
      var r = await DIRENC.readJson(filePath);
      if (r.value !== null && r.value !== undefined) {
        hadExisting = true;
        existingTs = _storeLatestAt(kind, r.value);
      }
    } else {
      var raw = await fsp.readFile(filePath, 'utf-8');
      if (raw && raw.trim()) {
        hadExisting = true;
        existingTs = _storeLatestAt(kind, JSON.parse(raw));
      }
    }
  } catch (e) { hadExisting = false; existingTs = 0; }
  if (hadExisting) counts.existing++;
  var snapshotLatest = _storeLatestAt(kind, snapshotVal);
  // 时间戳可靠性护栏：existingTs===0 或超出合理范围（如损坏写入 9999999999999 的未来
  // 时间戳）视为「无可靠时间戳」，不拦截覆盖 —— 使恢复路径能修复可解析但损坏的 store，
  // 而非把假「更新」当新数据跳过、让损坏静默残留。
  var nowMs = Date.now();
  var existingPlausible = existingTs > 0 && existingTs <= nowMs + 24 * 60 * 60 * 1000;
  if (hadExisting && existingPlausible && existingTs > snapshotLatest) {
    counts.skipped++;
    return 'skipped';
  }
  if (useDirenc) {
    var wr = await DIRENC.atomicWriteJson(filePath, snapshotVal);
    if (wr.ok) { counts.overwritten++; return 'written'; }
    // 区分 locked（只读跳过，非失败）与真实写错误（磁盘满/权限 → 如实计入 failed，避免静默隐藏失败）
    if (wr.locked) { counts.skipped++; return 'skipped'; }
    counts.failed++;
    return 'failed';
  }
  await helpers._atomicWriteJson(filePath, snapshotVal);
  counts.overwritten++;
  return 'written';
}

async function restoreFullExport(restore, opts) {
  var result = { ok: true, days: [] };
  if (!restore || typeof restore !== 'object' || !restore.days) return result;
  // 遮蔽门禁：masked===true 的导出是共享打码包（PII 已 *** 打码），若直接写回会把真实数据
  // 覆盖成占位符并伪装成无损还原。除非调用方显式确认（opts.confirmMaskedRestore===true，
  // 如 UI 弹窗明确提示「这是打码共享包，还原将写入 *** 占位符」），否则拒绝还原。
  // 自用无损还原必须使用 rawForRestore 导出的包（masked:false）。
  if (restore.masked === true && !(opts && opts.confirmMaskedRestore === true)) {
    return { ok: false, reason: 'masked_export_restore', masked: true, days: [] };
  }
  // userCustom（kind 级用户自定义文件）：写回 user-custom/<name>.json —— 与
  // exportJsonDay/exportJsonRange 顶层 userCustom 对称（目录 = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom')），
  // 使 full-export JSON 迁回完整还原用户自定义层，不静默丢弃。嵌套键（导出端递归枚举
  // user-custom 子目录产生，如 pipes/foo.json → user-custom/pipes/foo.json）逐级建父目录写回，
  // 使 pipes 插件/调度状态/生成报告经 full-export JSON 精确往返还原，与 backup-data 覆盖一致。
  if (restore.userCustom && typeof restore.userCustom === 'object' && !Array.isArray(restore.userCustom)) {
    try {
      var ucNames = Object.keys(restore.userCustom);
      if (ucNames.length) {
        var ucDir = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom');
        await fsp.mkdir(ucDir, { recursive: true });
        var ucCount = 0;
        for (var ui = 0; ui < ucNames.length; ui++) {
          var ucName = ucNames[ui];
          if (!/\.json$/i.test(ucName)) continue;
          var ucPath = path.join(ucDir, ucName);
          // 防路径逃逸（keys 来自外部导出文件）：目标必须仍位于 user-custom 目录内
          var resolved = path.resolve(ucPath);
          var baseResolved = path.resolve(ucDir);
          if (resolved !== baseResolved && resolved.indexOf(baseResolved + path.sep) !== 0) continue;
          await fsp.mkdir(path.dirname(ucPath), { recursive: true });
          await helpers._atomicWriteJson(ucPath, restore.userCustom[ucName]);
          ucCount++;
        }
        result.userCustom = ucCount;
      }
    } catch (e) {
      console.error('[importer] full-export user-custom restore failed', helpers._sanitizeError(String(e && e.message ? e.message : e)));
      result.ok = false;
    }
  }
  var dayKeys = Object.keys(restore.days);
  for (var i = 0; i < dayKeys.length; i++) {
    var dk = dayKeys[i];
    // 防路径逃逸：dayKey 来自外部导出文件，仅接受 YYYY-MM-DD（不含路径分隔符/..），
    // 非法 key 跳过，防止 path.join(<dir>, dk + '.json') 逃出数据目录
    if (typeof dk !== 'string' || !DATE_RE.test(dk)) continue;
    var r = restore.days[dk];
    if (!r || typeof r !== 'object') continue;
    var added = { dayKey: dk, summaries: 0, diary: 0, logDetail: 0, manualNotes: 0, imported: 0, existing: 0, overwritten: 0, skipped: 0, failed: 0 };
    try {
      if (Array.isArray(r.summaries)) {
        await fsp.mkdir(C.SUMM_DIR, { recursive: true });
        var t1 = path.join(C.SUMM_DIR, dk + '.json');
        // 路径包含校验（与 userCustom 分支同款）：目标必须位于 SUMM_DIR 内
        if (path.resolve(t1).indexOf(path.resolve(C.SUMM_DIR) + path.sep) !== 0) continue;
        var w1 = await _restoreStoreWithGuard('summaries', t1, r.summaries, added);
        if (w1 === 'written') added.summaries = r.summaries.length;
      }
      if (r.diary && typeof r.diary === 'object') {
        await fsp.mkdir(C.DIARY_DIR, { recursive: true });
        var t2 = path.join(C.DIARY_DIR, dk + '.json');
        if (path.resolve(t2).indexOf(path.resolve(C.DIARY_DIR) + path.sep) !== 0) continue;
        var w2 = await _restoreStoreWithGuard('diary', t2, r.diary, added, true);
        if (w2 === 'written') added.diary = 1;
      }
      if (r.logDetail && typeof r.logDetail === 'object') {
        await fsp.mkdir(C.LOG_DETAIL_DIR, { recursive: true });
        var t3 = path.join(C.LOG_DETAIL_DIR, dk + '.json');
        if (path.resolve(t3).indexOf(path.resolve(C.LOG_DETAIL_DIR) + path.sep) !== 0) continue;
        var w3 = await _restoreStoreWithGuard('logDetail', t3, r.logDetail, added, true);
        if (w3 === 'written') added.logDetail = 1;
      }
      if (Array.isArray(r.manualNotes)) {
        var mnDir = manualNotesDir();
        await fsp.mkdir(mnDir, { recursive: true });
        var t4 = path.join(mnDir, dk + '.json');
        if (path.resolve(t4).indexOf(path.resolve(mnDir) + path.sep) !== 0) continue;
        var w4 = await _restoreStoreWithGuard('manualNotes', t4, { notes: r.manualNotes }, added);
        if (w4 === 'written') added.manualNotes = r.manualNotes.length;
      }
      if (Array.isArray(r.imported) && r.imported.length) {
        // imported 条目本身即扁平结构，走 merge-preserve 还原（防并发覆盖）
        var mg = await mergePreserve(r.imported.map(function (e) { var c = Object.assign({}, e); c.date = dk; return c; }));
        added.imported = mg.added;
      }
      result.days.push(added);
    } catch (e) {
      console.error('[importer] full-export restore failed for', dk, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      result.ok = false;
    }
  }
  // ssa-full-export JSON 文本本身不含截图字节/压缩归档；是否实际丢图取决于导出端是否伴生了
  // 截图镜像目录（exportJsonDay/exportJsonRange 的 _mirrorJsonDayScreenshots）。按导出包
  // payload.screenshotsExcluded 如实标记 —— 已伴生截图时不再误报 imagesNotRestored，避免
  // 误导用户「全部图片丢失」；仅当确实未伴生（screenshotsExcluded=true）才提示另行保留
  // 目录/zip 备份。伴生截图目录本身的恢复由 main.js 目录导入路径（_importDataFromDir）处理。
  result.screenshotsExcluded = restore.screenshotsExcluded === true;
  result.imagesNotRestored = result.screenshotsExcluded;
  return result;
}

// ── 主入口 ──
async function importText(filePath, text, opts) {
  var det = detectFormat(filePath, text);
  // full-export 恢复模式：直接精确还原原生 store（summaries/diaries/log-details/
  // manual-notes），不走扁平 mergePreserve（仅 generic/markdown/csv/text 保留该路径）。
  if (det.restore) {
    var rst = await restoreFullExport(det.restore, opts);
    // 聚合各 day 的还原计数（summaries/diary/logDetail/manualNotes 逐条，imported 为 merge 新增数），
    // 使 UI 的「新增 N 条」反映真实还原量，而非恒为 0（restore 仍以 restored:true 标记身份）。
    var restoreAdded = 0;
    if (Array.isArray(rst.days)) {
      for (var rd = 0; rd < rst.days.length; rd++) {
        var rr = rst.days[rd];
        if (!rr) continue;
        restoreAdded += (Number(rr.summaries) || 0) + (Number(rr.diary) || 0) + (Number(rr.logDetail) || 0) + (Number(rr.manualNotes) || 0) + (Number(rr.imported) || 0);
      }
    }
    if (typeof rst.userCustom === 'number') restoreAdded += rst.userCustom;
    return {
      ok: rst.ok,
      reason: rst.reason,
      format: 'app-json',
      confidence: det.confidence,
      usedLLM: false,
      entries: (det.entries || []).length,
      added: restoreAdded,
      skipped: 0,
      days: rst.days,
      restored: true,
      // 透传 restoreFullExport 的截图缺失标记，供 UI 提示用户另行保留目录/zip 备份
      // （full-export JSON 不含截图字节/压缩归档，导出端 payload.screenshotsExcluded=true）。
      imagesNotRestored: rst.imagesNotRestored === true,
      screenshotsExcluded: rst.screenshotsExcluded === true,
      // 透传遮蔽标记：打码共享包被拒时（reason='masked_export_restore'）供 UI 明确告知用户。
      masked: rst.masked === true
    };
  }
  var entries = det.entries || [];
  var usedLLM = false;
  if (!entries.length || det.confidence < 0.5) {
    var llm = await llmExtract(text);
    if (llm && llm.length) { entries = llm; usedLLM = true; det = { format: 'llm', confidence: 0.8, entries: llm }; }
  }
  if (!entries.length) return { ok: false, reason: 'no_entries', format: det.format, confidence: det.confidence };
  var merge = await mergePreserve(entries);
  return {
    ok: true,
    format: det.format,
    confidence: det.confidence,
    usedLLM: usedLLM,
    entries: entries.length,
    added: merge.added,
    skipped: merge.skipped,
    days: merge.days
  };
}

async function importLogsFromFile(filePath) {
  var text = null;
  try { text = await fsp.readFile(filePath, 'utf-8'); } catch (e) {
    console.error('[importer] 读取失败:', filePath, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return { ok: false, reason: 'read_failed' };
  }
  return importText(filePath, text);
}

// ── ⑥ 截图导入：复制进 C.ROOT/<yyyy-MM>/<yyyy-MM-dd_HH>/ 命名 yyyy-MM-dd_HH-MM-SS.png ──
function screenshotTs(src, st) {
  var base = path.basename(src);
  var m = /^(\d{4})-(\d{2})-(\d{2})[_\s](\d{2})-(\d{2})-(\d{2})/.exec(base);
  if (m) {
    var d1 = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    if (!isNaN(d1.getTime())) return d1;
  }
  m = /^(\d{4})(\d{2})(\d{2})[_\s](\d{2})(\d{2})(\d{2})/.exec(base);
  if (m) {
    var d2 = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    if (!isNaN(d2.getTime())) return d2;
  }
  return new Date(st && st.mtimeMs ? st.mtimeMs : Date.now());
}

// 真实转码：用 Electron nativeImage 把任意源格式（JPG/GIF/WebP/BMP 等）解码并重新编码为 PNG buffer，
// 保证落盘文件的 MIME 与 .png 后缀一致（下游 collectBlockRecords/OCR 均按真 PNG 解析）。
// nativeImage 不可用或解码失败时回退原样复制（保持 .png 后缀以兼容下游目录扫描，best-effort）。
// 返回 Promise<boolean>（是否已写入真实 PNG）。
function _writePngNative(dest, src) {
  return new Promise(function (resolve) {
    var nativeImage = null;
    try { nativeImage = require('electron').nativeImage; } catch (e) { nativeImage = null; }
    if (!nativeImage || typeof nativeImage.createFromPath !== 'function') { resolve(false); return; }
    var img;
    try { img = nativeImage.createFromPath(src); } catch (e) { img = null; }
    if (!img || img.isEmpty()) { resolve(false); return; }
    var png;
    try { png = img.toPNG(); } catch (e) { png = null; }
    if (!png || !png.length) { resolve(false); return; }
    // 原子落盘（复用 helpers._atomicWriteFile 的 tmp+rename），进程中断也不会留下半个 PNG
    helpers._atomicWriteFile(dest, png)
      .then(function () { resolve(true); })
      .catch(function () { resolve(false); });
  });
}

async function importScreenshots(srcPaths) {
  var result = { ok: true, copied: 0, transcoded: 0, skipped: 0, failed: 0, days: [] };
  if (!Array.isArray(srcPaths)) srcPaths = srcPaths ? [srcPaths] : [];
  for (var i = 0; i < srcPaths.length; i++) {
    var src = srcPaths[i];
    if (!src || typeof src !== 'string') { result.failed++; continue; }
    try {
      var st = await fsp.stat(src);
      if (!st.isFile()) { result.failed++; continue; }
      var ext = path.extname(src).toLowerCase();
      if (['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'].indexOf(ext) === -1) { result.skipped++; continue; }
      var ts = screenshotTs(src, st);
      if (isNaN(ts.getTime())) { result.failed++; continue; }
      var ym = ts.getFullYear() + '-' + zeroPad2(ts.getMonth() + 1);
      var dk = ym + '-' + zeroPad2(ts.getDate());
      var hour = zeroPad2(ts.getHours());
      var name = dk + '_' + hour + '-' + zeroPad2(ts.getMinutes()) + '-' + zeroPad2(ts.getSeconds()) + '.png';
      var dir = path.join(C.ROOT, ym, dk + '_' + hour);
      var dest = path.join(dir, name);
      // 同秒连拍去重：命名仅到秒精度，同一秒内导入多张截图会撞上同一目标名。
      // 已存在时追加递增序号后缀消歧义（xxx_1.png/xxx_2.png...），绝不静默跳过或覆盖，防止突发导入丢图。
      if (fs.existsSync(dest)) {
        var baseName = name.slice(0, -4); // 去掉 '.png'
        var seq = 0;
        do {
          seq++;
          dest = path.join(dir, baseName + '_' + seq + '.png');
        } while (fs.existsSync(dest));
      }
      await fsp.mkdir(dir, { recursive: true });
      var wrotePng = await _writePngNative(dest, src);
      if (!wrotePng) await fsp.copyFile(src, dest);
      result.copied++;
      if (wrotePng) result.transcoded++;
      if (result.days.indexOf(dk) === -1) result.days.push(dk);
    } catch (e) {
      console.error('[importer] 截图导入失败:', src, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      result.failed++;
    }
  }
  return result;
}

function listImportFormats() {
  return FORMATS.slice();
}

module.exports = {
  listImportFormats,
  importLogsFromFile,
  importText,
  importScreenshots,
  readImportedEntries,
  listImportedDates,
  mergePreserve,
  importedDir
};
