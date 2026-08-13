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
var os = require('os'); // P3 下沉：extractZip 解压临时目录
var AdmZip = require('adm-zip'); // P3 下沉：extractZip 解压（原 main.js 依赖）
var C = require('../config');
var helpers = require('./helpers');
var DIRENC = require('./dir-encrypt'); // 目录级可选 AES-GCM 加密（P3）：diary/logDetail 还原走透明加解密
var du = require('./date-utils-shared');
var zeroPad2 = du.zeroPad2;

// P3 下沉：从 main.js _extractZip 迁入（ZIP 解压 + Zip-Bomb/Slip 防护）。逻辑零改动。
// SSAE 加密备份解密经 opts.decryptEncZipToTemp 注入（依赖 electron safeStorage，services 不直接依赖）。
var MAX_EXTRACT_SIZE = 1073741824; // 1GB total uncompressed limit to prevent Zip Bomb
var MAX_ZIP_ENTRIES = 10000;

async function extractZip(zipPath, destDir, opts) {
  var decryptEncZipToTemp = (opts && typeof opts.decryptEncZipToTemp === 'function') ? opts.decryptEncZipToTemp : null;
  var decryptTmp = null;
  try {
    // Validate ZIP magic bytes before extraction: PK\x03\x04 (local file header) or PK\x01\x02 (central directory)
    var magicBuf = Buffer.alloc(4);
    { const fd = await fsp.open(zipPath, 'r'); try { await fd.read(magicBuf, 0, 4, 0); } finally { await fd.close(); } }
    // [fix] .enc.zip encrypted backups carry an 'SSAE' magic header — decrypt to a temp plaintext zip first,
    // so generic preview/import flows (preview-import-zip / restore-preview / import-date-data-from-zip)
    // can handle encrypted backups without forcing the dedicated restore button.
    var extractSrc = zipPath;
    if (magicBuf.toString('latin1', 0, 4) === 'SSAE') {
      if (!decryptEncZipToTemp) throw new Error('加密备份解压缺少解密回调');
      decryptTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssa-decrypt-'));
      try { fs.chmodSync(decryptTmp, 0o700); } catch (ce) { /* best-effort */ }
      // _decryptEncZipToTemp returns { path, isEncrypted } — extractSrc must be the plaintext zip path
      extractSrc = (await decryptEncZipToTemp(zipPath, decryptTmp)).path;
      const dMagic = Buffer.alloc(4);
      { const fd2 = await fsp.open(extractSrc, 'r'); try { await fd2.read(dMagic, 0, 4, 0); } finally { await fd2.close(); } }
      if (dMagic[0] !== 0x50 || dMagic[1] !== 0x4b) {
        throw new Error('解密后的数据不是有效 ZIP 文件');
      }
    } else if (magicBuf[0] !== 0x50 || magicBuf[1] !== 0x4b || (magicBuf[2] !== 0x03 && magicBuf[2] !== 0x01 && magicBuf[2] !== 0x05)) {
      throw new Error('Not a valid ZIP file (magic byte mismatch)');
    }
    const zip = new AdmZip(extractSrc);
    const entries = zip.getEntries();
    if (entries.length > MAX_ZIP_ENTRIES) {
      throw new Error('ZIP extraction aborted: entry count (' + entries.length + ') exceeds maximum (' + MAX_ZIP_ENTRIES + ')');
    }
    var totalExtracted = 0;
    for (const entry of entries) {
      const normEntry = entry.entryName.replace(/\\/g, '/');
      const resolved = path.resolve(destDir, normEntry);
      const rel = path.relative(destDir, resolved);
      if (path.isAbsolute(rel) || rel.startsWith('..')) {
        throw new Error('Zip Slip 攻击已阻止: ' + entry.entryName);
      }
      // Reject symlink entries to prevent symlink-based path traversal
      if (entry.attr && ((entry.attr >>> 16) & 0xF000) === 0xA000) {
        throw new Error('Symlink entry rejected (path traversal prevention): ' + entry.entryName);
      }
      if (entry.isDirectory) {
        await fsp.mkdir(resolved, { recursive: true });
      } else {
        await fsp.mkdir(path.dirname(resolved), { recursive: true });
        // Zip-Bomb guard: check the entry's declared uncompressed size against the remaining
        // budget BEFORE entry.getData() allocates it fully into RAM, so a single oversized
        // entry (e.g. 1GB+ uncompressed) is rejected before any decompression buffer is created.
        const declaredSize = entry.header && typeof entry.header.size === 'number' ? entry.header.size : 0;
        const remainingBudget = MAX_EXTRACT_SIZE - totalExtracted;
        if (declaredSize > remainingBudget) {
          throw new Error('ZIP extraction aborted: entry "' + entry.entryName + '" uncompressed size (' + declaredSize + ' bytes) exceeds remaining budget (' + remainingBudget + ' bytes), 1GB limit (Zip Bomb protection)');
        }
        const data = entry.getData();
        totalExtracted += data.length;
        // Belt-and-suspenders: the actual decompressed size can exceed the declared header size;
        // re-check after decompression to cover streams that lie about their size.
        if (totalExtracted > MAX_EXTRACT_SIZE) {
          throw new Error('ZIP extraction aborted: total uncompressed size exceeds 1GB limit (Zip Bomb protection)');
        }
        await fsp.writeFile(resolved, data);
      }
    }
  } catch (e) {
    if (decryptTmp) try { fs.rmSync(decryptTmp, { recursive: true, force: true }); } catch (de) { console.warn('[extractZip] decrypt tmp cleanup:', helpers._sanitizeError(de)); }
    const msg = 'ZIP解压失败: ' + helpers._sanitizeError(e);
    console.error('[extractZip]', msg);
    throw new Error(msg);
  }
  if (decryptTmp) try { fs.rmSync(decryptTmp, { recursive: true, force: true }); } catch (de) { console.warn('[extractZip] decrypt tmp cleanup:', helpers._sanitizeError(de)); }
}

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


// P3 受控下沉：从 main.js _importDataFromDir 迁入（数据导入核心，deps 参数化）。逻辑零改动。
// deps 注入 main.js 特有依赖（settings/win/safeStorage 解密/10+ 编排函数/engine），services 不直接依赖 Electron/main 状态。

async function importDataFromDir(sourceDir, options, deps) {
  const backupRoot = path.resolve(sourceDir);
  const containmentCheck = deps.makeContainmentCheck(backupRoot);
  const dateStart = options.dateStart || null;
  const dateEnd   = options.dateEnd   || null;
  const filterScreenshots = options.filterScreenshots !== false;
  const filterSummaries   = options.filterSummaries   !== false;
  const filterDiaries     = options.filterDiaries     !== false;
  const strategy = options.strategy || 'skip';
  // 遮蔽门禁：manifest.masked===true 的目录导出是共享打码包（PII 已 *** 打码，见 services/export.js
  // exportDay/exportRange 写入 manifest.masked），直接导入会把真实数据覆盖成占位符并伪装成无损还原。
  // 与 services/importer.js restoreFullExport 同 gate —— 除非调用方显式确认
  // （options.confirmMaskedRestore===true，UI 弹窗明确告知「还原将写入 *** 占位符」），否则拒绝。
  try {
    const _maskedManifestPath = path.join(backupRoot, 'manifest.json');
    if (fs.existsSync(_maskedManifestPath)) {
      const _mf = JSON.parse(fs.readFileSync(_maskedManifestPath, 'utf-8'));
      if (_mf && _mf.masked === true && !(options && options.confirmMaskedRestore === true)) {
        return {
          ok: false,
          reason: 'masked_export_restore',
          masked: true,
          _validationError: '这是共享打码导出包（PII 已 *** 打码），为避免覆盖真实数据已拒绝还原；自用迁移请使用未打码的原始导出包',
          succeeded: 0, failed: 0, skipped: 0, snapshotPath: null, apiKeyNotIncluded: false, details: []
        };
      }
    }
  } catch (e) { console.warn('[import] masked-manifest check failed:', helpers._sanitizeError(e)); }
  // [+fix#16] Incremental mode: load manifest.json for SHA-256 based dedup
  let incManifest = null;
  if (strategy === 'incremental') {
    const manifestPath = path.join(backupRoot, 'manifest.json');
    try {
      if (fs.existsSync(manifestPath)) {
        incManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        if (!incManifest.files || !Array.isArray(incManifest.files)) incManifest = null;
      }
    } catch (e) { console.warn('[import] incremental manifest load failed:', helpers._sanitizeError(e)); incManifest = null; }
  }
  let succeeded = 0, failed = 0, skipped = 0;
  let _lockedRejectedTotal = 0; // R15：因目录加密锁定被拒的日志详情文件数（供 renderer 提示『请先解锁』）
  const _importDetails = [];

    // [8] Create automatic snapshot of current data before import (for rollback)
    // [fix#4] Check available disk space + cap age (7 days) + size limit (500MB)
  let snapshotPath = null;
  // [fix] Tracks when the rollback snapshot is skipped by the size/age/disk caps
  // so a warning can be surfaced before the import overwrites current data.
  let snapshotBlocked = null;
  const SNAPSHOT_AGE_DAYS = 7;
  const SNAPSHOT_MAX_BYTES = 524288000; // 500MB
  try {
    // Estimate snapshot size first (cache {path,size} so the snapshot copy below avoids a redundant stat per file)
    let estimatedSize = 0;
    let estimatedFiles = [];
    const rootEntries = await fsp.readdir(C.ROOT).catch(() => []);
    for (const mon of rootEntries) {
      if (!/^\d{4}-\d{2}$/.test(mon)) continue;
      const monAge = (Date.now() - new Date(mon + '-01').getTime());
      if (monAge > SNAPSHOT_AGE_DAYS * deps.engine.MS_PER_DAY) continue; // Cap age to 7 days
      const monPath = path.join(C.ROOT, mon);
      try {
        if (!(await fsp.stat(monPath)).isDirectory()) continue;
        const hourDirs = await fsp.readdir(monPath);
        for (const hour of hourDirs) {
          if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
          const hourPath = path.join(monPath, hour);
          try {
            const files = await fsp.readdir(hourPath);
            for (const f of files) {
              if (f.endsWith('.png') || f === 'data.json') {
                const estFile = path.join(hourPath, f);
                let estSize = 0;
                try { estSize = (await fsp.stat(estFile)).size; } catch (e) { console.warn("[snapshot-estimate] hour file stat failed", helpers._sanitizeError(e)); }
                estimatedSize += estSize;
                estimatedFiles.push({ path: estFile, size: estSize });
                if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
              }
            }
          } catch (e) { console.warn("[snapshot-estimate] hour dir readdir failed", helpers._sanitizeError(e)); }
          if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
        }
      } catch (e) { console.warn("[snapshot-estimate] month dir stat/readdir failed", helpers._sanitizeError(e)); }
      if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
    }
    // Also estimate summaries and diaries
    const summDir = C.SUMM_DIR;
    if (fs.existsSync(summDir)) {
      const summFiles = await fsp.readdir(summDir);
      for (const sf of summFiles) {
        if (sf.endsWith('.json')) {
          const estFile = path.join(summDir, sf);
          let estSize = 0;
          try { estSize = (await fsp.stat(estFile)).size; } catch (e) { console.warn("[snapshot-estimate] summary file stat failed", helpers._sanitizeError(e)); }
          estimatedSize += estSize;
          estimatedFiles.push({ path: estFile, size: estSize });
          if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
        }
      }
    }
    const diaryDir = C.DIARY_DIR;
    if (fs.existsSync(diaryDir)) {
      const diaryFiles = await fsp.readdir(diaryDir);
      for (const df of diaryFiles) {
        if (df.endsWith('.json')) {
          const estFile = path.join(diaryDir, df);
          let estSize = 0;
          try { estSize = (await fsp.stat(estFile)).size; } catch (e) { console.warn("[snapshot-estimate] diary file stat failed", helpers._sanitizeError(e)); }
          estimatedSize += estSize;
          estimatedFiles.push({ path: estFile, size: estSize });
          if (estimatedSize > SNAPSHOT_MAX_BYTES) break;
        }
      }
    }
    if (estimatedSize > SNAPSHOT_MAX_BYTES) {
      snapshotBlocked = 'size';
      console.warn('[import] snapshot size (' + Math.round(estimatedSize / 1048576) + 'MB) exceeds 500MB limit, skipping snapshot creation');
    } else if (estimatedSize === 0) {
      // Detect whether data exists but was excluded by the 7-day age cap
      snapshotBlocked = rootEntries.some(mon => /^\d{4}-\d{2}$/.test(mon)) ? 'age' : null;
      if (snapshotBlocked) console.warn('[import] all data older than ' + SNAPSHOT_AGE_DAYS + ' days, skipping snapshot creation');
      else console.warn('[import] no data to snapshot, skipping');
    } else {
      // Verify destination has 2x estimated size free before starting copy
      // Use statfs real free-space query (Node 18+), same approach as backup-data's space check
      try {
        const st = fs.statfsSync(os.tmpdir());
        const freeBytes = st.bavail * st.bsize;
        if (freeBytes < estimatedSize * 2) {
          snapshotBlocked = 'disk';
          console.warn('[import] insufficient disk space for snapshot (need ~' + Math.round(estimatedSize * 2 / 1048576) + 'MB free, have ' + Math.round(freeBytes / 1048576) + 'MB), skipping snapshot');
          estimatedFiles = [];
        }
      } catch (spaceErr) {
        snapshotBlocked = 'disk';
        console.warn('[import] disk-space check for snapshot failed (' + helpers._sanitizeError(spaceErr) + '), skipping snapshot');
        estimatedFiles = [];
      }
      if (estimatedFiles.length > 0 && !options.skipSnapshot) {
        snapshotPath = path.join(os.tmpdir(), 'ssa-pre-restore-snapshot-' + Date.now());
        await fsp.mkdir(snapshotPath, { recursive: true });
        let copiedBytes = 0;
        for (const item of estimatedFiles) {
          const srcPath = item.path;
          const rel = srcPath.startsWith(C.SUMM_DIR + path.sep) ? path.join('summaries', path.relative(C.SUMM_DIR, srcPath)) : srcPath.startsWith(C.DIARY_DIR + path.sep) ? path.join('diaries', path.relative(C.DIARY_DIR, srcPath)) : path.relative(C.ROOT, srcPath);
          const destPath = path.join(snapshotPath, rel);
          // [+fix#1] Guard against snapshot path escape: path.relative() may yield '../summaries/..',
          // which path.join() would normalize outside the snapshot dir (into <os.tmpdir>/summaries).
          if (!destPath.startsWith(snapshotPath + path.sep)) {
            console.warn('[import] snapshot path escape blocked, skipping: ' + destPath);
            continue;
          }
          await fsp.mkdir(path.dirname(destPath), { recursive: true });
          await fsp.copyFile(srcPath, destPath);
          copiedBytes += item.size;
          if (copiedBytes > SNAPSHOT_MAX_BYTES) break;
        }
        console.log('[import] snapshot created: ' + estimatedFiles.length + ' files, ' + Math.round(copiedBytes / 1048576) + 'MB at ' + snapshotPath);
      }
    }
  } catch (e) { console.warn('[import] snapshot creation failed:', helpers._sanitizeError(e)); snapshotPath = null; snapshotBlocked = 'error'; }
  // [fix] Rollback-safety net: when the snapshot is skipped by the size/age/disk caps, surface an
  // explicit warning before proceeding — otherwise an overwrite import silently destroys current
  // data with no rollback possible. skipSnapshot callers (e.g. snapshot-restore) already hold a
  // separate pre-rollback copy, so they are exempt.
  if (!snapshotPath && snapshotBlocked && !options.skipSnapshot && (strategy === 'overwrite' || strategy === 'merge')) {
    const proceed = await deps.requireNativeConfirm('回滚保护不可用',
      '无法创建回滚快照（数据量过大、数据时间过旧或磁盘空间不足）',
      '继续导入将覆盖当前截图、总结与日记，且无法回滚。\n\n建议先手动备份数据目录后再继续。是否继续？');
    if (!proceed) {
      return { succeeded: 0, failed: 0, skipped: 0, snapshotPath: null, _validationError: '用户取消：无法创建回滚快照，导入已中止', _snapshotCancelled: true };
    }
  }
  // [8] Save snapshot path to return value (appended at function end)

  // [18] Pre-validate directory structure: must have at least one YYYY-MM directory or summaries/ or diaries/
  try {
    const rootEntries = await fsp.readdir(backupRoot);
    const hasMonthDir = rootEntries.some(e => /^\d{4}-\d{2}$/.test(e));
    const hasSummaries = rootEntries.includes('summaries');
    const hasDiaries = rootEntries.includes('diaries');
    if (!hasMonthDir && !hasSummaries && !hasDiaries) {
      return { succeeded: 0, failed: 0, _validationError: '备份目录结构无法识别：未找到 YYYY-MM 截图目录（summaries/ 和 diaries/）' };
    }
  } catch (e) {
    console.warn('[import] directory read failed:', helpers._sanitizeError(e));
    return { succeeded: 0, failed: 0, _validationError: '备份目录读取失败: ' + helpers._sanitizeError(e) };
  }

  // [+fix#15] Disk space check: test writeability before starting import
  try {
    const spaceTestFile = path.join(C.ROOT, '.ssa-space-test-' + Date.now());
    try {
      fs.writeFileSync(spaceTestFile, Buffer.alloc(65536));
      fs.unlinkSync(spaceTestFile);
    } catch (spaceErr) {
      console.warn('[import] disk space test failed:', helpers._sanitizeError(spaceErr));
      return { succeeded: 0, failed: 0, _validationError: '磁盘空间不足或目录不可写: ' + helpers._sanitizeError(spaceErr) };
    }
  } catch (e) { console.warn('[import] disk space check:', helpers._sanitizeError(e)); }

  // __ Per-file progress feedback __
  let _progressCurrent = 0;
  let _progressTotal = 0;
  const _PROGRESS_EVERY = 5;

  // Pre-count total files for progress tracking. A single traversal of the source
  // backup dir both builds and counts the screenshot file list; the copy loop below
  // reuses the list instead of re-scanning the tree (removes one redundant scan).
  const _importFileList = [];
  if (filterScreenshots) {
    try {
      const monthDirs = await fsp.readdir(backupRoot);
      for (const month of monthDirs.sort()) {
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        const monthPath = path.join(backupRoot, month);
        try { if (!(await fsp.stat(monthPath)).isDirectory()) continue; } catch (e) { console.warn('[import] monthPath stat failed:', helpers._sanitizeError(e)); continue; }
        try {
          containmentCheck(monthPath);
          const hourDirs = await fsp.readdir(monthPath);
          for (const hour of hourDirs.sort()) {
            if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
            if (dateStart || dateEnd) {
              const datePart = hour.substring(0, 10);
              if (!du.isDateInRange(datePart, dateStart, dateEnd)) continue;
            }
            const hourPath = path.join(monthPath, hour);
            try {
              containmentCheck(hourPath);
              if (!(await fsp.stat(hourPath)).isDirectory()) continue;
              const files = await fsp.readdir(hourPath);
              for (const file of files) {
                if (!file.endsWith('.png') && file !== 'data.json') continue;
                // Match filenames whitelist filtering used by the copy loop below
                if (options.filenames && Array.isArray(options.filenames) && options.filenames.length > 0) {
                  // [data-loss] When restoring specific PNGs via dataJsonForFilenames (restore-backup-files),
                  // also pull the per-hour data.json from any hour dir containing a requested PNG so the
                  // restored screenshot keeps its analysis records (merged by image key in the copy loop).
                  if (file === 'data.json' && Array.isArray(options.dataJsonForFilenames) && options.dataJsonForFilenames.length > 0) {
                    if (!options.dataJsonForFilenames.some(fn => files.includes(fn))) continue;
                  } else if (!options.filenames.includes(file)) {
                    continue;
                  }
                }
                _importFileList.push({ srcPath: path.join(hourPath, file), month, hour, file });
              }
            } catch (e) { console.warn('[import] fs op failed:', helpers._sanitizeError(e)); }
          }
        } catch (e) { console.warn('[import] fs op failed:', helpers._sanitizeError(e)); }
      }
    } catch (e) { console.warn('[import] fs op failed:', helpers._sanitizeError(e)); }
  }
  _progressTotal = _importFileList.length;

  if (filterSummaries) {
    try {
      const files = await fsp.readdir(path.join(backupRoot, 'summaries')).catch(function() { return []; });
      _progressTotal += files.filter(function(f) {
        if (!f.endsWith('.json') || !/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) return false;
        // Match filenames whitelist filtering in the import loop below
        if (options.filenames && Array.isArray(options.filenames) && options.filenames.length > 0) {
          if (!options.filenames.includes(f)) return false;
        }
        if (dateStart || dateEnd) {
          const datePart = f.replace('.json', '');
          if (!du.isDateInRange(datePart, dateStart, dateEnd)) return false;
        }
        return true;
      }).length;
    } catch (e) { console.warn('[import] fs op failed:', helpers._sanitizeError(e)); }
  }

  if (filterDiaries) {
    try {
      const files = await fsp.readdir(path.join(backupRoot, 'diaries')).catch(function() { return []; });
      _progressTotal += files.filter(function(f) {
        if (!f.endsWith('.json') || !/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) return false;
        // Match filenames whitelist filtering in the import loop below
        if (options.filenames && Array.isArray(options.filenames) && options.filenames.length > 0) {
          if (!options.filenames.includes(f)) return false;
        }
        if (dateStart || dateEnd) {
          const datePart = f.replace('.json', '');
          if (!du.isDateInRange(datePart, dateStart, dateEnd)) return false;
        }
        return true;
      }).length;
    } catch (e) { console.warn('[import] fs op failed:', helpers._sanitizeError(e)); }
  }

  function _emitImportProgress() {
    if (deps.win && !deps.win.isDestroyed()) {
      try { deps.win.webContents.send('import-progress', { current: _progressCurrent, total: _progressTotal }); } catch (e) { console.warn('[import] fs op failed:', helpers._sanitizeError(e)); }
    }
  }

  if (_progressTotal > 0) { _emitImportProgress(); }

  if (filterScreenshots) {
    // Reuse the screenshot file list built during the progress pre-count above — no re-scan.
    try {
      for (const item of _importFileList) {
        const srcFile = item.srcPath;
        containmentCheck(srcFile);
        const destDir = path.join(C.ROOT, item.month, item.hour);
        await fsp.mkdir(destDir, { recursive: true });
        _progressCurrent++;
        if (_progressCurrent % _PROGRESS_EVERY === 0 || _progressCurrent === _progressTotal) { _emitImportProgress(); }
        const destPath = path.join(destDir, item.file);
        try {
          const destExists = await fsp.access(destPath).then(() => true).catch(() => false);
          // [+fix#16] Incremental mode: skip if SHA-256 matches manifest
          if (strategy === 'incremental' && incManifest && destExists) {
            const relPath = path.relative(backupRoot, srcFile).replace(/\\/g, '/');
            const manEntry = incManifest.files.find(mf => mf.path === relPath);
            if (manEntry) {
              try {
                const destHash = await deps.sha256Stream(destPath);
                if (destHash === manEntry.sha256) { skipped++; continue; }
              } catch (e) { console.warn('[import] incremental sha256 check failed:', helpers._sanitizeError(e)); }
            }
          }
          // [+fix] Per-hour data.json: for 'merge'/'skip' into an existing hour dir the PNGs
          // with unique basenames still get copied, so merge the source records into the
          // existing data.json instead of skipping the whole file (newly-copied PNGs would
          // otherwise be left without record entries).
          // [data-loss] Same union-merge when a dataJsonForFilenames whitelist accompanies
          // restored PNGs (restore-backup-files): merge the backup records in instead of a
          // wholesale overwrite, which would drop records for screenshots still present locally.
          if (item.file === 'data.json' && destExists && (strategy === 'merge' || strategy === 'skip' || (Array.isArray(options.dataJsonForFilenames) && options.dataJsonForFilenames.length > 0))) {
            const added = await deps.mergeDataJson(srcFile, destPath);
            if (added >= 0) {
              succeeded++;
              _importDetails.push({ file: 'data.json', action: strategy === 'merge' ? 'merge' : 'append', date: item.hour.substring(0, 10) });
              continue;
            }
            // merge failed — fall through to the default skip/overwrite handling below
          }
          if (strategy === 'overwrite' || !destExists || strategy === 'incremental') {
            await fsp.copyFile(srcFile, destPath);
            succeeded++;
            _importDetails.push({ file: path.basename(srcFile), action: 'copy', date: item.hour.substring(0, 10) });
          } else { skipped++; }
        } catch (e) { console.warn('[import] screenshot copy failed:', helpers._sanitizeError(e)); failed++; }
      }
    } catch (e) { console.warn('[import] screenshot import:', helpers._sanitizeError(e)); }
  }

  if (filterSummaries) {
    const summResult = await deps.importJSONSubdir(backupRoot, 'summaries', C.SUMM_DIR, strategy, incManifest, dateStart, dateEnd, containmentCheck, (existing, incoming) => {
      if (Array.isArray(existing) && Array.isArray(incoming)) {
        const existingKeys = new Set(existing.map(r => r.block || r.timeRange));
        const merged = [...existing];
        for (const r of incoming) { const key = r.block || r.timeRange; if (key && !existingKeys.has(key)) { merged.push(r); existingKeys.add(key); } }
        return merged;
      }
      return null;
    }, function() { _progressCurrent++; if (_progressCurrent % _PROGRESS_EVERY === 0 || _progressCurrent === _progressTotal) { _emitImportProgress(); } }, options.filenames, false /* summaries 未加密 */);
    succeeded += summResult.succeeded;
    failed += summResult.failed;
    skipped += summResult.skipped;
    _importDetails.push(...summResult.details);
  }

  if (filterDiaries) {
    const diaryResult = await deps.importJSONSubdir(backupRoot, 'diaries', C.DIARY_DIR, strategy, incManifest, dateStart, dateEnd, containmentCheck, (existing, incoming) => {
      if (existing && incoming && typeof existing === 'object' && typeof incoming === 'object') {
        const merged = Object.assign({}, existing);
        for (const k of Object.keys(incoming)) { if (incoming[k] != null) merged[k] = incoming[k]; }
        return merged;
      }
      return null;
    }, function() { _progressCurrent++; if (_progressCurrent % _PROGRESS_EVERY === 0 || _progressCurrent === _progressTotal) { _emitImportProgress(); } }, options.filenames, true /* diaries 在加密目录，走 DIRENC */);
    succeeded += diaryResult.succeeded;
    failed += diaryResult.failed;
    skipped += diaryResult.skipped;
    _importDetails.push(...diaryResult.details);
  }
  // [restore-gap] Export/backup packages carry compressed-only dates as archives/*.zip
  // (see export-date-data / backup-data). Restore them back into C.ROOT/yyyy-MM so
  // listCompressedArchives()/findCompressedArchive() see the date again and the sole
  // surviving screenshot copy of a compressed-only day is not silently dropped.
  if (options.filterArchives !== false) {
    try {
      const archResult = await deps.engine.importCompressedArchives(backupRoot, C.ROOT, dateStart, dateEnd);
      succeeded += archResult.restored;
      skipped += archResult.skipped;
      failed += archResult.failed;
      if (archResult.restored > 0) _importDetails.push({ file: 'archives/*.zip', action: 'copy', date: '' });
      if (archResult.failed > 0) console.warn('[import] ' + archResult.failed + ' archive restore(s) failed');
    } catch (e) { console.warn('[import] compressed-archives restore:', helpers._sanitizeError(e)); failed++; }
  }
  // [backup-restore] Restore data-root sibling dirs that backup-data now carries into
  // the restore point (log-details/ organized logs + userNotes, manual-notes/ off-screen
  // 补记, user-custom/ aliases/category overrides/day tags/goals.json). Without this the
  // backup-side copy loop would produce dead data — these annotations never survived a
  // restore. Unlike importCompressedArchives (which never clobbers current data), a
  // restore/rollback must REPAIR corrupt/older siblings, so overwrite:true replaces any
  // already-present files with the backed-up versions rather than silently keeping them.
  // [fix] Scope the sibling restore to the import's intent:
  //  - restore-backup-files (options.filenames whitelist and/or filterSettings/filterArchives
  //    pinned off) only wants back the missing screenshot/summary/diary files — it must NOT
  //    clobber the user's whole annotation set, so sibling restore is skipped entirely.
  //  - A date-scoped import (dateStart/dateEnd) restores only the in-range day files of the
  //    date-keyed siblings (log-details / manual-notes); the kind-level dirs (user-custom /
  //    imported) cannot be date-scoped and are left untouched to avoid overwriting
  //    out-of-range/global annotations.
  //  - strategy 'skip'/'incremental'/'merge' stays non-destructive (skipExisting=true);
  //    only an explicit full overwrite restore/rollback (strategy === 'overwrite') replaces
  //    already-present files.
  const _hasFilenames = Array.isArray(options.filenames) && options.filenames.length > 0;
  const _siblingRestoreEligible = !_hasFilenames && options.filterSettings !== false && options.filterArchives !== false;
  if (_siblingRestoreEligible) {
    try {
      const sibOverwrite = strategy === 'overwrite';
      for (const sibName of deps.engine.DATA_SIBLING_DIRS) {
        if ((dateStart || dateEnd) && sibName !== 'log-details' && sibName !== 'manual-notes') continue;
        const sibRes = (dateStart || dateEnd)
          ? await deps.restoreSiblingDateRange(sibName, backupRoot, path.dirname(C.ROOT), dateStart, dateEnd, sibOverwrite)
          : await deps.engine.restoreDataRootSibling(sibName, backupRoot, path.dirname(C.ROOT), { overwrite: sibOverwrite });
        const restored = sibRes.copied + (sibRes.overwritten || 0);
        if (restored > 0) { succeeded += restored; _importDetails.push({ file: sibName + '/', action: 'copy', date: '' }); }
        if (sibRes.skipped > 0) { console.warn('[import] data-root sibling restore skipped ' + sibRes.skipped + ' already-present file(s) in ' + sibName); }
        if (sibRes.failed > 0) { failed += sibRes.failed; console.warn('[import] data-root sibling restore had failures for ' + sibName + ': ' + sibRes.failed); }
        // R15：锁定明文源被拒单独累计——不混入 failed（用户需要知道是「加密锁定」而非「损坏」）
        if (sibRes.lockedRejected > 0) _lockedRejectedTotal += sibRes.lockedRejected;
      }
    } catch (e) { console.warn('[import] data-root sibling restore:', helpers._sanitizeError(e)); failed++; }
  }
  // [11] Import deps.settings.json from backup root if available (sanitize API keys)
  if (options.filterSettings !== false) {
    try {
      const settingsSrc = path.join(backupRoot, 'settings.json');
      if (fs.existsSync(settingsSrc)) {
        // [11a] Apply the atomic config snapshot produced by engine.exportConfig() at
        // backup time via engine.importConfig(), so FULL runtime config (custom endpoint/
        // model, cleanup policy, trusted fingerprints, audit trail) round-trips on restore,
        // not just the safe subset staged below. dataRoot / allowLocalDev are stripped to
        // honor the gated-change policy (same rule as deps.settings.json below); provider is left
        // to the deps.settings.json block below so the decrypted API key is re-applied alongside it.
        const snapPath = path.join(backupRoot, 'config-snapshot.json');
        let snapApplied = false;
        try {
          if (fs.existsSync(snapPath)) {
            const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
            if (snap && typeof snap === 'object') {
              delete snap.dataRoot;
              delete snap.allowLocalDev;
              delete snap.allowLocalDevConfirmed;
              delete snap.provider;
              if (await deps.engine.importConfig(snap)) {
                snapApplied = true;
                _importDetails.push({ file: 'config-snapshot.json', action: 'apply', date: '' });
              }
            }
          }
        } catch (e) { console.warn('[import] config-snapshot.json apply failed:', helpers._sanitizeError(e)); failed++; }
        // [data-restore] When config-snapshot.json is absent or corrupt, the audit trail that
        // backup-data wrote as a standalone sessionDir/audit-config.jsonl ([2a], lines ~3353-3358)
        // would otherwise be dead data — importConfig() is the only audit consumer and it got no
        // snapshot to read. Backfill the in-memory ring from that standalone file and flush it to
        // the (new) data root so the backed-up audit trail survives. loadConfigAudit() dedupes
        // against the current ring, so this is safe to run on top of a partial importConfig.
        if (!snapApplied) {
          const auditLoaded = C.loadConfigAudit(backupRoot);
          if (auditLoaded > 0) {
            C.persistConfigAudit();
            _importDetails.push({ file: 'audit-config.jsonl', action: 'restore', date: '' });
          }
        }
        const rawSettings = JSON.parse(fs.readFileSync(settingsSrc, 'utf-8'));
        // Sanitize: redact sensitive keys (API-key material + encryption flag; backup encryption
        // must be re-confirmed by the user after restore, never silently re-enabled from a snapshot).
        delete rawSettings.glmApiKey;
        delete rawSettings.encryptedApiKey;
        delete rawSettings._pbkdf2Pass;
        delete rawSettings.backupEncrypt;
        delete rawSettings._backupEncPayload;
        // dirEnc 状态剥离：目录加密的 enabled/salt/hash 必须唯一经 config-snapshot.json →
        // importConfig → setDirEncState 恢复。若直接导入 deps.settings 里的 dirEncEnabled=true 而无快照
        // 同步（export-day/export-date-data 导出包不带 config-snapshot.json），运行时 C.dirEncEnabled
        // 仍 false 但 deps.settings 已置 true → 重启进入 enabled+locked，明文还原的日记/log-details 全部
        // 变只读，旧密码未知即永久锁在明文数据外。剥离后快照缺失时 dirEnc 保持关闭（明文可读）。
        delete rawSettings.dirEncEnabled;
        delete rawSettings.dirEncSalt;
        delete rawSettings.dirEncHash;
        // Gated keys are intentionally NOT imported: dataRoot redirects where the app reads/writes
        // data, backupDir is the sanctioned base trusted by restore-preview / browse-backup-dir /
        // get-restore-points / restore-backup-files (round-tripping it from a snapshot would bypass
        // the native-dialog select-backup-dir flow), and allowLocalDev must not be re-enabled from a
        // snapshot. These paths only change through the gated set-data-dir / select-backup-dir /
        // toggle-allow-local-dev flows.
        delete rawSettings.dataRoot;
        delete rawSettings.backupDir;
        delete rawSettings.allowLocalDev;
        delete rawSettings.allowLocalDevConfirmed;
        // Apply the WHOLE remaining sanitized deps.settings.json — backup schedule/time/retention/
        // exclude-patterns/poll, cloud-backup enable/endpoint, appearance/visual (fontSize,
        // bgOpacity, bgColor, flashIntensity, flowIntensity), export filename prefix/schedule/
        // history, backupHistory, cadence, cleanup, provider/model/custom endpoint — instead of the
        // former safe subset, so a backup->restore no longer silently resets these to defaults.
        Object.assign(deps.settings, rawSettings);
        // [data-restore] Re-sync the runtime cloud-backup endpoint holder: the imported
        // encryptedBackupEndpoint ciphertext just replaced the on-disk value, but the in-memory
        // plaintext backupCloudEndpoint would otherwise still point to the pre-restore endpoint and,
        // after a restart, loadSettings would silently regress the endpoint to the backup's stale
        // (possibly expired presigned) URL. Decrypt the freshly imported ciphertext back into the
        // runtime holder so disk ciphertext and memory plaintext stay consistent; if this machine
        // cannot decrypt it (e.g. no safeStorage), blank it and prompt for re-entry.
        if (deps.settings.encryptedBackupEndpoint) {
          try { deps.settings.backupCloudEndpoint = deps.decryptBackupEndpoint(deps.settings.encryptedBackupEndpoint) || ''; }
          catch (e) { console.warn('[import] cloud backup endpoint decrypt failed:', helpers._sanitizeError(e)); deps.settings.backupCloudEndpoint = ''; }
          if (!deps.settings.backupCloudEndpoint) console.warn('[import] cloud backup endpoint undecryptable on this machine — please re-enter endpoint');
        }
        // [fix deps.settings-persistence] Mirror loadSettings so imported deps.settings take effect
        // immediately — previously non-subset fields were dropped, never applied to runtime
        // config, never persisted, and never cache-invalidated until restart or an unrelated save.
        if (deps.settings.provider && deps.settings.provider !== 'custom') {
          const _importKey = C.getGLM_Api_Key();
          C.setProvider(deps.settings.provider, _importKey ? _importKey.toString('utf-8') : '');
          if (_importKey) _importKey.fill(0);
        }
        // Apply the SAME runtime overrides as loadSettings (interval/summ/abort/poll/cleanup/
        // activeHour/privacy) so a backup->restore stays in lock-step with a fresh load — the former
        // verbatim copy drifted and silently dropped privacyMaskExport/privacyScanDays/allowLocalDev.
        deps.applySettingsOverrides();
        // [fix incomplete-save] Mirror importConfig()'s runtime rawRestoreExport into the
        // deps.settings object so the subsequent deps.saveSettings() persists it; otherwise a restored
        // true value lives only in config.js memory and silently reverts to false on restart.
        deps.settings.rawRestoreExport = C.rawRestoreExport;
        // BYO-LLM 供应商列表（P3）：备份携带 llmProviders 元数据（密钥已剥离），恢复后重输 Key
        await deps.restoreLlmProvidersFromSettings();
        // [diary] deps.applySettingsOverrides() only updates _diaryIntervalMs (loadSettings relies on
        // startSummCycle to build the timer later); a live restore must rebuild the running timer.
        if (deps.settings.diaryInterval !== undefined && deps.settings.diaryInterval !== null && Number(deps.settings.diaryInterval) > 0) {
          if (deps.diaryTimer) clearInterval(deps.diaryTimer);
          deps.diaryTimer = setInterval(() => deps.diaryTick(), _diaryIntervalMs);
        }
        deps.invalidateSettingsCache();
        await deps.saveSettings();
        succeeded++;
        _importDetails.push({ file: 'settings.json', action: 'copy', date: '' });
      }
    } catch (e) { console.warn('[import] deps.settings.json import:', helpers._sanitizeError(e)); failed++; }
  }
  deps.invalidateAllCaches(false);
  // [config-compl] Backups never carry the API key: config-snapshot.json is key-free by
  // design (exportConfig's apiKeyIncluded:false) and deps.settings.json restore strips
  // glmApiKey/encryptedApiKey. Surface that gap so the restore UI can tell the user to
  // re-enter the key after restore instead of silently leaving the app with no working
  // credentials. True only when deps.settings/config-snapshot were actually restored.
  const apiKeyNotIncluded = (_importDetails || []).some(d => d.file === 'settings.json' || d.file === 'config-snapshot.json');
  return { succeeded, failed, skipped, lockedRejected: _lockedRejectedTotal, snapshotPath, apiKeyNotIncluded, details: (_importDetails || []).slice(0, 100) };
}


// P3 受控下沉：从 main.js _scanImportDir 迁入（导入目录扫描预览，deps 参数化）。逻辑零改动。
// deps 注入 main.js 特有编排函数（categorizeConflict/scanJSONSubdir/scanImportDayList）。

async function scanImportDir(basePath, strategy, dateStart, dateEnd, deps) {
  let screenshotCount = 0, summaryCount = 0, diaryCount = 0, dataJsonCount = 0;
  let conflictNew = 0, conflictSkip = 0, conflictOverwrite = 0, conflictMerge = 0;
  // [+诊断] 按天统计：导入包截图天数 + 本地已有截图天数（供"截图 X 天"与"你已有"展示）
  const shotDays = new Set();
  const localShotDays = new Set();
  const conflictAction = (exists) => {
    const a = deps.categorizeConflict(exists, strategy);
    if (a === 'new') conflictNew++;
    else if (a === 'overwrite') conflictOverwrite++;
    else if (a === 'merge') conflictMerge++;
    else conflictSkip++;
  };
  try {
    const monthDirs = await fsp.readdir(basePath);
    for (const month of monthDirs.sort()) {
      const monthPath = path.join(basePath, month);
      try { if (!(await fsp.stat(monthPath)).isDirectory()) continue; } catch (e) { console.warn('[scanImportDir] monthPath stat:', helpers._sanitizeError(e)); continue; }
      if (!/^\d{4}-\d{2}$/.test(month)) continue;
      try {
        const hourDirs = await fsp.readdir(monthPath);
        for (const hour of hourDirs.sort()) {
          if (!/^\d{4}-\d{2}-\d{2}_\d{2}$/.test(hour)) continue;
          const datePart = hour.substring(0, 10); // [+诊断] 提到外层：无论是否日期过滤，按天统计都需要
          if (dateStart || dateEnd) {
            if (!du.isDateInRange(datePart, dateStart, dateEnd)) continue;
          }
          const hourPath = path.join(monthPath, hour);
          try {
            if (!(await fsp.stat(hourPath)).isDirectory()) continue;
            const files = await fsp.readdir(hourPath);
            for (const file of files) {
              if (file.endsWith('.png')) {
                screenshotCount++;
                // [+诊断] 记录该天有截图 + 本地是否已有该截图（供按天统计）
                shotDays.add(datePart);
                if (fs.existsSync(path.join(C.ROOT, month, hour, file))) localShotDays.add(datePart);
                conflictAction(fs.existsSync(path.join(C.ROOT, month, hour, file)));
              } else if (file === 'data.json') {
                // Per-hour data.json records are also copied/merged by _importDataFromDir, so they must be
                // counted AND conflict-categorized here so the preview matches the real import.
                // For 'merge'/'skip' into an existing hour dir the records are actually merged/appended
                // into the existing data.json (not skipped), so categorize those as 'merge'.
                dataJsonCount++;
                if (fs.existsSync(path.join(C.ROOT, month, hour, 'data.json')) && (strategy === 'merge' || strategy === 'skip')) {
                  conflictMerge++;
                } else {
                  conflictAction(fs.existsSync(path.join(C.ROOT, month, hour, 'data.json')));
                }
              }
            }
          } catch (e) { console.warn('[scanImportDir] hour inner file scan:', helpers._sanitizeError(e)); }
        }
      } catch (e) { console.warn('[scanImportDir] month hours scan:', helpers._sanitizeError(e)); }
    }
  } catch (e) { console.warn('[scanImportDir] base monthDirs scan:', helpers._sanitizeError(e)); }
  summaryCount = await deps.scanJSONSubdir(basePath, 'summaries', C.SUMM_DIR, dateStart, dateEnd, conflictAction);
  // diaries 在加密目标目录：dirEnc 启用且 locked（只读）时，实际导入对「源带 SSADIR1 魔数」的日记
  // 会走 copy-back 成功（R6/R7 的 srcIsEncrypted 允许，解锁后同钥可解），对「源为明文」的日记全部
  // localSkipped（locked 读不到明文）。预览必须与实际一致：逐文件探测源魔数——带魔数按 conflictAction
  // 统计（将被复制），明文源计 conflictSkip。否则预览全计 skip 而实际密文被还原，统计偏离。
  const diariesLocked = DIRENC.isEnabled && DIRENC.isEnabled() && DIRENC.isUnlocked && !DIRENC.isUnlocked();
  if (diariesLocked) {
    const _diaryDir = path.join(basePath, 'diaries');
    diaryCount = await deps.scanJSONSubdir(basePath, 'diaries', C.DIARY_DIR, dateStart, dateEnd, function() {
      // conflictAction 签名 (exists)：需要感知文件魔数，无法在 _scanJSONSubdir 回调内读文件名——
      // 改为外层统计（见下方 _scanLockedDiaries 计数）。
      conflictSkip++;
    });
    // 密文源日记（copy-back 会成功）应从 skip 中扣除并按 conflictAction 计入新增/覆盖
    try {
      const _dfiles = await fsp.readdir(_diaryDir);
      for (const _df of _dfiles.sort()) {
        if (!_df.endsWith('.json')) continue;
        if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(_df)) continue;
        if (dateStart || dateEnd) { const _dp = _df.replace('.json', ''); if (!du.isDateInRange(_dp, dateStart, dateEnd)) continue; }
        try {
          // R12：只读前 7 字节探测魔数，避免整文件 readFileSync（阻塞主进程）测 7 字节
          const _fd2 = fs.openSync(path.join(_diaryDir, _df), 'r');
          let _magic2 = false;
          try { const _b2 = Buffer.alloc(7); const _nr2 = fs.readSync(_fd2, _b2, 0, 7, 0); _magic2 = _nr2 === 7 && _b2.toString('latin1') === 'SSADIR1'; }
          finally { fs.closeSync(_fd2); }
          if (_magic2) {
            // 实际导入行为（_importJSONSubdir）：locked 密文源 + dest 已存在时——
            //  overwrite 策略 → copyFile 覆盖（L2203）→ 类别从 skip 变 overwrite → 撤销盲计 skip + 计 overwrite
            //  merge/skip 策略 → existingRd.locked → localSkipped（L2223）→ 类别保持 skip → 不撤销盲计
            //  dest 不存在 → copy-back 成功 → 类别从 skip 变 new → 撤销盲计 skip + 计新增
            // R12：仅当真实类别改变才 conflictSkip--，否则保留盲计 skip（否则文件从预览消失 → undercount）。
            const _destExists = fs.existsSync(path.join(C.DIARY_DIR, _df));
            if (_destExists && strategy === 'overwrite') { conflictSkip--; conflictOverwrite++; }
            else if (_destExists) { /* merge/skip：实际导入也 skip → 保持盲计 skip，不撤销 */ }
            else { conflictSkip--; conflictAction(false); } // 'new'
          }
        } catch (e) { /* 读源失败按 skip 保留 */ }
      }
    } catch (e) { console.warn('[scanImportDir] locked diaries magic probe:', helpers._sanitizeError(e)); }
  } else {
    diaryCount = await deps.scanJSONSubdir(basePath, 'diaries', C.DIARY_DIR, dateStart, dateEnd, conflictAction);
  }
  // [+诊断] 按天统计 summaries/diaries 天数（导入包），供导入诊断面板"要导入 X 天"展示
  const summDays = await deps.scanImportDayList(basePath, 'summaries', dateStart, dateEnd);
  const diaryDays = await deps.scanImportDayList(basePath, 'diaries', dateStart, dateEnd);
  const stratLabels = { skip: '跳过冲突', overwrite: '覆盖冲突', merge: '合并冲突' };
  // [+fix#17] Collect content diff info for conflicting JSON files (summaries/diaries)
  // Shows first 5 lines of actual content difference
  function _computeContentDiff(srcContent, destContent) {
    const srcLines = srcContent.split('\n');
    const destLines = destContent.split('\n');
    const maxLines = Math.max(srcLines.length, destLines.length);
    const changedLines = [];
    for (let i = 0; i < maxLines && changedLines.length < 5; i++) {
      const s = i < srcLines.length ? srcLines[i] : '';
      const d = i < destLines.length ? destLines[i] : '';
      if (s !== d) {
        changedLines.push({ line: i + 1, src: s.substring(0, 200), dest: d.substring(0, 200) });
      }
    }
    return { srcLines: srcLines.length, destLines: destLines.length, diff: changedLines.length > 0 ? changedLines : 'identical' };
  }
  const conflicts = [];
  if (conflictSkip + conflictOverwrite + conflictMerge > 0) {
    // Check summaries for conflicts
    for (const sf of (await fsp.readdir(path.join(basePath, 'summaries')).catch(() => []))) {
      if (!sf.endsWith('.json')) continue;
      const destPath = path.join(C.SUMM_DIR, sf);
      if (fs.existsSync(destPath)) {
        try {
          const srcContent = fs.readFileSync(path.join(basePath, 'summaries', sf), 'utf-8');
          const destContent = fs.readFileSync(destPath, 'utf-8');
          conflicts.push({ file: 'summaries/' + sf, type: 'summary', ..._computeContentDiff(srcContent, destContent) });
        } catch (e) { console.warn('[scanImportDir] summary conflict diff:', helpers._sanitizeError(e)); }
      }
    }
    for (const df of (await fsp.readdir(path.join(basePath, 'diaries')).catch(() => []))) {
      if (!df.endsWith('.json')) continue;
      const destPath2 = path.join(C.DIARY_DIR, df);
      if (fs.existsSync(destPath2)) {
        // dirEnc 启用且 locked（只读）：实际导入会全部 localSkipped，冲突预览必须与实际一致。
        // 计数已由上方 _scanJSONSubdir 的 diariesLocked 回调统一计入 conflictSkip，此处只标注不做
        // diff（locked 读不到明文，diff 只会显示全部差异夸大冲突），绝不重复 conflictSkip++。
        if (DIRENC.isEnabled && DIRENC.isEnabled() && DIRENC.isUnlocked && !DIRENC.isUnlocked()) {
          conflicts.push({ file: 'diaries/' + df, type: 'diary', action: 'skip', note: '目标目录已加密未解锁，日记将被跳过' });
          continue;
        }
        try {
          const _srcPath = path.join(basePath, 'diaries', df);
          // 备份源可能带 SSADIR1 魔数（backup-data 密文包）→ decryptAnyPath 解密；明文源原样读。
          // 若解密失败（dirEnc 关闭时 decryptAnyPath 返回 null）且源确实带魔数 → 无法生成可读 diff，
          // 且真实导入会因 dirEnc 关闭而 localFailed/拒绝——推 skip 标注而非读密文字节显示乱码 diff。
          let _srcIsMagic = false;
          try { const _fd3 = fs.openSync(_srcPath, 'r'); try { const _b3 = Buffer.alloc(7); const _nr3 = fs.readSync(_fd3, _b3, 0, 7, 0); _srcIsMagic = _nr3 === 7 && _b3.toString('latin1') === 'SSADIR1'; } finally { fs.closeSync(_fd3); } } catch (e) { /* 读源失败走下方兜底 */ }
          const _decSrc = await DIRENC.decryptAnyPath(_srcPath);
          if (_srcIsMagic && _decSrc == null) {
            conflicts.push({ file: 'diaries/' + df, type: 'diary', action: 'skip', note: '备份源为密文且目录加密未启用/无法解密，将跳过' });
            continue;
          }
          const srcContent2 = _decSrc || fs.readFileSync(_srcPath, 'utf-8');
          // diaries 目标在加密目录（dirEnc enabled 时是密文字节）：走 DIRENC.readJson 取明文 value 再
          // 序列化，避免对密文做 diff 显示乱码/误判冲突。locked 时 value 为 null → 视为无既有内容。
          let destContent2 = '';
          try { const _dr = await DIRENC.readJson(destPath2); if (_dr && _dr.value != null) destContent2 = JSON.stringify(_dr.value, null, 2); } catch (e) { destContent2 = ''; }
          conflicts.push({ file: 'diaries/' + df, type: 'diary', ..._computeContentDiff(srcContent2, destContent2) });
        } catch (e) { console.warn('[scanImportDir] diary conflict diff:', helpers._sanitizeError(e)); }
      }
    }
  }
  // [+诊断] 按天：导入包 vs 本地已有 vs 将新增 + 完整性（有截图没日记的天，可能漏记）
  const _localSumm = new Set(), _localDiary = new Set();
  for (const dk of summDays) if (fs.existsSync(path.join(C.SUMM_DIR, dk + '.json'))) _localSumm.add(dk);
  for (const dk of diaryDays) if (fs.existsSync(path.join(C.DIARY_DIR, dk + '.json'))) _localDiary.add(dk);
  const _newSumm = summDays.filter(d => !_localSumm.has(d));
  const _newDiary = diaryDays.filter(d => !_localDiary.has(d));
  const _shotArr = [...shotDays].sort();
  const _missingDiary = _shotArr.filter(d => !diaryDays.includes(d));
  const daysInfo = {
    import: { screenshots: _shotArr, summaries: summDays, diaries: diaryDays },
    existing: { screenshots: [...localShotDays].sort(), summaries: [..._localSumm].sort(), diaries: [..._localDiary].sort() },
    new: { summaries: _newSumm, diaries: _newDiary },
    conflicts: { summaries: [..._localSumm].sort(), diaries: [..._localDiary].sort() },
    completeness: { screenshotDays: _shotArr.length, diaryDays: diaryDays.length, missingDiaryDays: _missingDiary }
  };
  return {
    ok: true,
    summary: {
      totalFiles: screenshotCount + dataJsonCount + summaryCount + diaryCount,
      byType: { screenshots: screenshotCount, dataJson: dataJsonCount, summaries: summaryCount, diaries: diaryCount },
      byAction: { '新增': conflictNew, '跳过': conflictSkip, '覆盖': conflictOverwrite, '合并': conflictMerge },
      strategyLabel: stratLabels[strategy] || strategy,
      conflicts: conflicts.slice(0, 50), // cap at 50 conflicts to keep response size manageable
      days: daysInfo // [+诊断] 按天统计（导入/已有/新增/冲突/完整性）
    }
  };
}


module.exports = {
  listImportFormats,
  importLogsFromFile,
  importText,
  importScreenshots,
  readImportedEntries,
  listImportedDates,
  mergePreserve,
  importedDir,
  extractZip,
  importDataFromDir,
  scanImportDir,
};
