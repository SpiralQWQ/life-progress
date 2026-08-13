// search.js — 跨天全文搜索
// 索引五类来源并支持跨全部字段的子串检索：
//   ① log-details/<dayKey>.json   → type:"log"   （overview.autoSummary / section.title+autoSummary /
//                                               bullet.description / bullet.ocrText 全部行 / 所有层级 userNotes）
//   ② summaries/<dayKey>.json     → type:"block" （project / category / description）
//   ③ diaries/<dayKey>.json       → type:"diary" （summary / top3 / highlights / todos / suggestions / tips）
//   ④ manual-notes/<dayKey>.json  → type:"manual"（每条补记 title / content）
//   ⑤ user-custom/tagsByDay.json  → type:"custom"（day tags / notes）
// 索引条目对外形如 {dayKey, type, title, text}；内部附带 segments（字段分段）+ lower（小写全文），
// 用于按字段权重计分（title×3, description×2, ocrText×1, userNotes×2）、判定首个命中字段与生成摘要。
// 容错：任何来源/文件读取失败一律静默跳过，绝不 throw。
const path = require('path');
const fsp = require('fs').promises;
const C = require('../config');
const DIRENC = require('./dir-encrypt'); // 目录级可选 AES-GCM 加密（P3）：日志详情/日记读取透明解密
const PRIV = require('./privacy'); // P2 PII 打码：overview.autoSummary 索引前打码，与时间线/导出打码口径一致

// ── 模块级索引缓存（懒加载；force 可重建）──
let _index = null;          // 构建完成的索引条目数组（空数组也表示已构建过）
let _indexStats = null;     // { indexedDays, indexSize }
let _tagIndex = null;       // 小写标签 → [entryIdx] 映射（构建时一次生成，_searchByTag 精确命中 O(命中数)）
let _buildInFlight = null;  // 并发去重：正在进行的 build 任务
let _buildGen = 0;          // 构建代际：invalidateIndex 递增，用于丢弃失效后的旧构建结果

// 仅索引 yyyy-MM-dd.json 形态的日期文件
const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.json$/;
// 摘要上下文长度（±30 字）
const SNIPPET_CONTEXT = 30;
// 单次检索最多返回条数
const TOP_N = 100;

// 字段类别 → 权重（title×3, description×2, ocrText×1, userNotes×2, tag×3）
function _fieldWeight(field) {
  switch (field) {
    case 'title': return 3;
    case 'tag': return 3;
    case 'description': return 2;
    case 'userNotes': return 2;
    case 'ocrText': return 1;
    default: return 1;
  }
}

// 字段类别 → 扫描顺序（决定首个命中点与 text 拼接顺序）
function _fieldOrder(field) {
  switch (field) {
    case 'title': return 0;
    case 'tag': return 1;
    case 'description': return 2;
    case 'ocrText': return 3;
    case 'userNotes': return 4;
    default: return 5;
  }
}

// 标签数组去重（保序、剔除非法项）——索引条目的精确标签过滤 / 分段来源
function _cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  var seen = {};
  var out = [];
  for (var i = 0; i < tags.length; i++) {
    var t = tags[i];
    if (typeof t !== 'string' || !t.trim()) continue;
    t = t.trim();
    if (Object.prototype.hasOwnProperty.call(seen, t)) continue;
    seen[t] = true;
    out.push(t);
  }
  return out;
}

// 把标签追加为 'tag' 分段（以 # 前缀呈现，使全文子串检索也能命中标签名）
function _addTagSegments(segments, tags) {
  var t = _cleanTags(tags);
  if (!t.length) return;
  _addSegment(segments, 'tag', t.map(function (x) { return '#' + x; }).join(' '));
}

// 追加一个非空分段；空串/空白忽略。text 统一换行符后 trim。
function _addSegment(segments, field, text) {
  if (typeof text !== 'string') return;
  var t = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!t) return;
  segments.push({ field: field, text: t, lower: t.toLowerCase() });
}

// 将字符串数组按行连接，跳过空项
function _joinLines(arr) {
  if (!Array.isArray(arr)) return '';
  var parts = [];
  for (var i = 0; i < arr.length; i++) {
    var v = arr[i];
    if (typeof v === 'string' && v.trim()) parts.push(v);
  }
  return parts.join('\n');
}

// 由分段构建一条索引条目：对外字段 {dayKey,type,title,text}，内部附带 segments/lower/tags。
// tags 追加为 'tag' 分段（全文检索可命中）；tags 字段供精确标签过滤（{tag:...}）。
// 空分段（无任何可检索文本）返回 null。
function _makeEntry(dayKey, type, title, segments, tags) {
  if (!segments) segments = [];
  var tagsArr = _cleanTags(tags);
  _addTagSegments(segments, tagsArr);
  if (segments.length === 0) return null;
  segments.sort(function (a, b) { return _fieldOrder(a.field) - _fieldOrder(b.field); });
  var texts = [];
  for (var i = 0; i < segments.length; i++) texts.push(segments[i].text);
  var text = texts.join('\n');
  return { dayKey: dayKey, type: type, title: title, text: text, lower: text.toLowerCase(), segments: segments, tags: tagsArr };
}

// 统计子串在文本中的命中次数（大小写不敏感，不重叠计数）
function _countHits(textLower, q) {
  if (!textLower || !q) return 0;
  var count = 0;
  var idx = textLower.indexOf(q);
  while (idx !== -1) {
    count++;
    idx = textLower.indexOf(q, idx + q.length);
  }
  return count;
}

// 根据 text 中的绝对位置定位所属字段（text = segments 按 _fieldOrder 排序后用 '\n' 连接）
function _locateField(entry, absPos) {
  var segs = entry.segments || [];
  if (!segs.length) return 'title';
  var offset = 0;
  for (var i = 0; i < segs.length; i++) {
    var seg = segs[i];
    if (absPos >= offset && absPos < offset + seg.text.length) return seg.field;
    offset += seg.text.length + 1; // +1 为连接用的换行符
  }
  return segs[0].field;
}

// 首个命中点上下文 ±30 字；换行压成 ' / ' 便于单行展示；截断处补 '...'
function _makeSnippet(text, qLen, idx) {
  var start = Math.max(0, idx - SNIPPET_CONTEXT);
  var end = Math.min(text.length, idx + qLen + SNIPPET_CONTEXT);
  var prefix = start > 0 ? '...' : '';
  var suffix = end < text.length ? '...' : '';
  return prefix + text.slice(start, end).replace(/\n/g, ' / ') + suffix;
}

// 对单条索引条目计分并生成摘要/命中字段
function _scoreEntry(entry, q, qLen) {
  var segs = entry.segments || [];
  var score = 0;
  for (var i = 0; i < segs.length; i++) {
    var hits = _countHits(segs[i].lower, q);
    if (hits > 0) score += hits * _fieldWeight(segs[i].field);
  }
  if (score <= 0) return { score: 0, snippet: '', matchedField: '' };
  var firstAbs = entry.lower.indexOf(q);
  return { score: score, snippet: _makeSnippet(entry.text, qLen, firstAbs), matchedField: _locateField(entry, firstAbs) };
}

// ① log-details/<dayKey>.json
async function _scanLogDetails() {
  var entries = [];
  var files;
  try { files = await fsp.readdir(C.LOG_DETAIL_DIR); } catch (e) { return entries; }
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    if (!DATE_FILE_RE.test(f)) continue;
    var dayKey = f.slice(0, -5);
    try {
      var r = await DIRENC.readJson(path.join(C.LOG_DETAIL_DIR, f));
      var data = r.value;
      if (!data || typeof data !== 'object') continue;
      // 天级条目：overview.autoSummary → description；overview/day 级 userNotes → userNotes
      var daySegs = [];
      var overview = (data.overview && typeof data.overview === 'object') ? data.overview : {};
      if (typeof overview.autoSummary === 'string' && overview.autoSummary.trim()) {
        _addSegment(daySegs, 'description', PRIV.maskText(overview.autoSummary));
      }
      var dayNotes = [];
      if (typeof overview.userNotes === 'string' && overview.userNotes.trim()) dayNotes.push(overview.userNotes);
      if (typeof data.userNotes === 'string' && data.userNotes.trim()) dayNotes.push(data.userNotes);
      if (dayNotes.length) _addSegment(daySegs, 'userNotes', dayNotes.join('\n'));
      var dayEntry = _makeEntry(dayKey, 'log', dayKey, daySegs, data.tags);
      if (dayEntry) entries.push(dayEntry);
      // 逐 section 条目：title / autoSummary+bullet.description / bullet.ocrText / 各级 userNotes / tags
      var sections = Array.isArray(data.sections) ? data.sections : [];
      for (var s = 0; s < sections.length; s++) {
        var sec = sections[s];
        if (!sec || typeof sec !== 'object') continue;
        var segs = [];
        if (typeof sec.title === 'string' && sec.title.trim()) _addSegment(segs, 'title', sec.title);
        var descParts = [];
        if (typeof sec.autoSummary === 'string' && sec.autoSummary.trim()) descParts.push(sec.autoSummary);
        var ocrParts = [];
        var noteParts = [];
        if (typeof sec.userNotes === 'string' && sec.userNotes.trim()) noteParts.push(sec.userNotes);
        var secTags = Array.isArray(sec.tags) ? sec.tags.slice() : [];
        var bullets = Array.isArray(sec.bullets) ? sec.bullets : [];
        for (var b = 0; b < bullets.length; b++) {
          var bl = bullets[b];
          if (!bl || typeof bl !== 'object') continue;
          if (typeof bl.description === 'string' && bl.description.trim()) descParts.push(bl.description);
          if (Array.isArray(bl.ocrText)) {
            for (var o = 0; o < bl.ocrText.length; o++) {
              var ln = bl.ocrText[o];
              if (typeof ln === 'string' && ln.trim()) ocrParts.push(ln);
            }
          }
          if (typeof bl.userNotes === 'string' && bl.userNotes.trim()) noteParts.push(bl.userNotes);
          if (Array.isArray(bl.tags) && bl.tags.length) secTags = secTags.concat(bl.tags);
        }
        if (descParts.length) _addSegment(segs, 'description', descParts.join('\n'));
        if (ocrParts.length) _addSegment(segs, 'ocrText', ocrParts.join('\n'));
        if (noteParts.length) _addSegment(segs, 'userNotes', noteParts.join('\n'));
        var secTitle = (typeof sec.title === 'string' && sec.title.trim()) ? sec.title : dayKey;
        var secEntry = _makeEntry(dayKey, 'log', secTitle, segs, secTags);
        if (secEntry) entries.push(secEntry);
      }
    } catch (e) {
      // 单个文件读取/解析失败静默跳过
    }
  }
  return entries;
}

// ② summaries/<dayKey>.json
async function _scanSummaries() {
  var entries = [];
  var files;
  try { files = await fsp.readdir(C.SUMM_DIR); } catch (e) { return entries; }
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    if (!DATE_FILE_RE.test(f)) continue;
    var dayKey = f.slice(0, -5);
    try {
      var r = await DIRENC.readJson(path.join(C.SUMM_DIR, f));
      var data = r.value;
      if (!Array.isArray(data)) continue;
      for (var b = 0; b < data.length; b++) {
        var bl = data[b];
        if (!bl || typeof bl !== 'object') continue;
        var segs = [];
        var title = '';
        if (typeof bl.project === 'string' && bl.project.trim()) { title = bl.project; _addSegment(segs, 'title', bl.project); }
        var descParts = [];
        if (typeof bl.category === 'string' && bl.category.trim()) descParts.push(bl.category);
        if (typeof bl.description === 'string' && bl.description.trim()) descParts.push(bl.description);
        if (descParts.length) _addSegment(segs, 'description', descParts.join('\n'));
        if (!segs.length) continue;
        var t = title || (typeof bl.timeRange === 'string' && bl.timeRange.trim() ? bl.timeRange : dayKey);
        var e = _makeEntry(dayKey, 'block', t, segs);
        if (e) entries.push(e);
      }
    } catch (e2) {
      // 单个文件读取/解析失败静默跳过
    }
  }
  return entries;
}

// ③ diaries/<dayKey>.json
async function _scanDiaries() {
  var entries = [];
  var files;
  try { files = await fsp.readdir(C.DIARY_DIR); } catch (e) { return entries; }
  var fields = ['summary', 'top3', 'highlights', 'todos', 'suggestions', 'tips'];
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    if (!DATE_FILE_RE.test(f)) continue;
    var dayKey = f.slice(0, -5);
    try {
      var r = await DIRENC.readJson(path.join(C.DIARY_DIR, f));
      var data = r.value;
      if (!data || typeof data !== 'object') continue;
      var parts = [];
      for (var k = 0; k < fields.length; k++) {
        var v = data[fields[k]];
        if (typeof v === 'string' && v.trim()) parts.push(v);
        else if (Array.isArray(v)) {
          for (var j = 0; j < v.length; j++) {
            var item = v[j];
            if (typeof item === 'string' && item.trim()) parts.push(item);
          }
        }
      }
      if (!parts.length) continue;
      var segs = [];
      _addSegment(segs, 'description', parts.join('\n'));
      var e = _makeEntry(dayKey, 'diary', dayKey, segs, data.tags);
      if (e) entries.push(e);
    } catch (e3) {
      // 单个文件读取/解析失败静默跳过
    }
  }
  return entries;
}

// ④ manual-notes/<dayKey>.json —— 屏幕之外 / 非截图时段的手动补记（{notes:[{title,content,...}]}）
// 每条补记独立成条目（title 作为标题，title+content 入索引），与 _scanDiaries 同为 _addSegment 分段形状。
async function _scanManualNotes() {
  var entries = [];
  var dir = path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes');
  var files;
  try { files = await fsp.readdir(dir); } catch (e) { return entries; }
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    if (!DATE_FILE_RE.test(f)) continue;
    var dayKey = f.slice(0, -5);
    try {
      var r = await DIRENC.readJson(path.join(dir, f));
      var data = r.value;
      if (!data || !Array.isArray(data.notes)) continue;
      for (var n = 0; n < data.notes.length; n++) {
        var note = data.notes[n];
        if (!note || typeof note !== 'object') continue;
        var segs = [];
        var title = '';
        if (typeof note.title === 'string' && note.title.trim()) { title = note.title.trim(); _addSegment(segs, 'title', note.title); }
        if (typeof note.content === 'string' && note.content.trim()) _addSegment(segs, 'description', note.content);
        if (!segs.length) continue;
        var e = _makeEntry(dayKey, 'manual', title || dayKey, segs);
        if (e) entries.push(e);
      }
    } catch (e2) {
      // 单个文件读取/解析失败静默跳过
    }
  }
  return entries;
}

// ⑤b imported/<dayKey>.json —— 外部导入条目（importer.js mergePreserve 落盘 {entries:[...]}：
// CSV/Markdown/纯文本/full-export 迁入）。每条条目独立成索引项（project 作标题，
// description+content+timeRange 入索引，type:"imported"），否则导入数据对全文搜索不可见。
async function _scanImported() {
  var entries = [];
  var dir = path.join(C.LOG_DETAIL_DIR, '..', 'imported');
  var files;
  try { files = await fsp.readdir(dir); } catch (e) { return entries; }
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    if (!DATE_FILE_RE.test(f)) continue;
    var dayKey = f.slice(0, -5);
    try {
      var r = await DIRENC.readJson(path.join(dir, f));
      var data = r.value;
      if (!data || !Array.isArray(data.entries)) continue;
      for (var n = 0; n < data.entries.length; n++) {
        var imp = data.entries[n];
        if (!imp || typeof imp !== 'object') continue;
        var segs = [];
        var title = '';
        if (typeof imp.project === 'string' && imp.project.trim()) { title = imp.project.trim(); _addSegment(segs, 'title', imp.project); }
        var descParts = [];
        if (typeof imp.description === 'string' && imp.description.trim()) descParts.push(imp.description);
        if (typeof imp.content === 'string' && imp.content.trim() && descParts.indexOf(imp.content) === -1) descParts.push(imp.content);
        if (descParts.length) _addSegment(segs, 'description', descParts.join('\n'));
        if (typeof imp.timeRange === 'string' && imp.timeRange.trim()) _addSegment(segs, 'description', imp.timeRange);
        if (!segs.length) continue;
        var e = _makeEntry(dayKey, 'imported', title || dayKey, segs, imp.tags);
        if (e) entries.push(e);
      }
    } catch (e2) {
      // 单个文件读取/解析失败静默跳过
    }
  }
  return entries;
}

// ⑤ user-custom/ —— 用户自定义每日标签 / 备注 + 目标 / 习惯
//   tagsByDay.json（{[dayKey]:{tags:[],notes:''}}）→ 每日一条 type:"custom"；
//   goals.json（{goals:[{id,target,name,targetMinutes,scope,key,enabled}]}）→ 每个目标一条
//   type:"custom" 条目（dayKey 用固定哨兵 'goals'，目标不绑定具体日期），使目标名称/目标值
//   可被全文检索命中（如「每天读书 2 小时」）。
//   ★ 哨兵说明：'goals' 不是 yyyy-MM-dd 日期。_doBuild 的天数统计（daySet）已按 DATE_FILE_RE
//   过滤该哨兵，不会虚增 indexedDays；下游消费 searchAll/_searchByTag 结果时若把 dayKey 当
//   日期解析/跳转，必须跳过 /^\d{4}-\d{2}-\d{2}$/ 之外的行（见 renderer.js doSearch 守卫）。
async function _scanUserCustom() {
  var entries = [];
  var dir = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom');
  // tagsByDay.json —— 缺失/损坏静默跳过（不 return，继续读 goals.json）
  var data = null;
  try {
    var r = await DIRENC.readJson(path.join(dir, 'tagsByDay.json'));
    data = r.value;
  } catch (e) { data = null; }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (var dayKey in data) {
      if (!Object.prototype.hasOwnProperty.call(data, dayKey)) continue;
      if (!DATE_FILE_RE.test(dayKey + '.json')) continue;
      var day = data[dayKey];
      if (!day || typeof day !== 'object') continue;
      var parts = [];
      var tags = Array.isArray(day.tags) ? day.tags : [];
      for (var t = 0; t < tags.length; t++) {
        if (typeof tags[t] === 'string' && tags[t].trim()) parts.push(tags[t]);
      }
      if (typeof day.notes === 'string' && day.notes.trim()) parts.push(day.notes);
      if (!parts.length) continue;
      var segs = [];
      _addSegment(segs, 'description', parts.join('\n'));
      var e = _makeEntry(dayKey, 'custom', dayKey, segs);
      if (e) entries.push(e);
    }
  }
  // goals.json —— 每个目标一条索引项；名称/目标分钟/范围/键入 description 分段。
  try {
    var gR = await DIRENC.readJson(path.join(dir, 'goals.json'));
    var gObj = gR.value;
    var goals = (gObj && typeof gObj === 'object' && !Array.isArray(gObj) && Array.isArray(gObj.goals)) ? gObj.goals : [];
    for (var g = 0; g < goals.length; g++) {
      var goal = goals[g];
      if (!goal || typeof goal !== 'object') continue;
      var target = (typeof goal.target === 'string' && goal.target.trim()) ? goal.target.trim() : '';
      var name = (typeof goal.name === 'string' && goal.name.trim()) ? goal.name.trim() : '';
      if (!target && !name) continue;
      var gParts = [target || name];
      if (name && name !== target) gParts.push(name);
      if (typeof goal.targetMinutes === 'number' && goal.targetMinutes > 0) gParts.push(goal.targetMinutes + ' 分钟');
      if (typeof goal.scope === 'string' && goal.scope.trim()) gParts.push(goal.scope);
      if (typeof goal.key === 'string' && goal.key.trim()) gParts.push(goal.key);
      var gSegs = [];
      _addSegment(gSegs, 'description', gParts.join('\n'));
      var ge = _makeEntry('goals', 'custom', target || name, gSegs);
      if (ge) entries.push(ge);
    }
  } catch (e) {
    // goals.json 缺失/损坏：静默跳过
  }
  return entries;
}

// 实际构建（不抛错：各来源扫描器已吞掉全部 IO/解析异常）
async function _doBuild() {
  _index = null;
  _indexStats = null;
  _tagIndex = null;
  var gen = _buildGen;
  // 六类来源互不依赖，并行扫描缩短构建时间（各扫描器已吞掉自身 IO/解析异常）
  var scanned = await Promise.all([
    _scanLogDetails(),
    _scanSummaries(),
    _scanDiaries(),
    _scanManualNotes(),
    _scanUserCustom(),
    _scanImported()
  ]);
  // 构建期间索引被 invalidateIndex 失效过（gen 不匹配）→ 丢弃本次结果，
  // 避免用扫描旧文件的陈旧数据覆盖新构建。
  if (gen !== _buildGen) return { indexedDays: 0, indexSize: 0 };
  var entries = [];
  for (var s = 0; s < scanned.length; s++) entries = entries.concat(scanned[s]);
  var daySet = {};
  // 仅把 yyyy-MM-dd 形态的真实日期计入天数集合：goals.json 的索引条目使用非日期哨兵
  // dayKey 'goals'（见 _scanUserCustom），若计入会虚增 indexedDays，且下方归档日期去重
  // （daySet[adk]）只需真实日期键，哨兵无需入集。searchAll/_searchByTag 消费结果时若按
  // 日期解析 dayKey，应跳过 !/^\d{4}-\d{2}-\d{2}$/ 的哨兵行（如渲染层点击结果时忽略）。
  for (var i = 0; i < entries.length; i++) {
    if (DATE_FILE_RE.test(entries[i].dayKey + '.json')) daySet[entries[i].dayKey] = true;
  }
  // 压缩归档日期并集：compress-date-data + delete-date-screenshots 后，某些天的原始
  // OCR/活动文本仅存于 <dayKey>_screenshots.zip。与 listDataDates()/computeStorageStats()
  // 的枚举对齐，把这些归档-only 日期也纳入搜索索引：已有条目的日期跳过，其余发出
  // bounded 占位条目（type:"archived"，description 含日期与归档提示），使该日期至少可
  // 按日期全文检索到（原文在压缩包内）。require('./summary') 懒加载避免加载期副作用，
  // 失败静默跳过（该日期不进索引，行为退化回修复前）。
  var summaryMod = null;
  try { summaryMod = require('./summary'); } catch (e) { summaryMod = null; }
  var archivedDays = [];
  if (summaryMod && typeof summaryMod.listCompressedArchives === 'function') {
    try { archivedDays = await summaryMod.listCompressedArchives(); } catch (e) { archivedDays = []; }
  }
  for (var a = 0; a < archivedDays.length; a++) {
    var adk = archivedDays[a];
    if (daySet[adk]) continue;
    daySet[adk] = true;
    var aSegs = [];
    _addSegment(aSegs, 'description', adk + ' 已压缩归档，原文存于压缩包');
    var ae = _makeEntry(adk, 'archived', adk, aSegs);
    if (ae) entries.push(ae);
  }
  // 标签 → 条目下标映射：构建时一次生成，_searchByTag 按标签查询时直接命中，免全量线性扫描。
  // _index 每次整体替换、从不原地修改，因此下标在整个代际内保持有效。
  var tagIndex = {};
  for (var j = 0; j < entries.length; j++) {
    var tags = entries[j].tags || [];
    for (var k = 0; k < tags.length; k++) {
      var t = String(tags[k]).toLowerCase();
      if (!t) continue;
      if (!Object.prototype.hasOwnProperty.call(tagIndex, t)) tagIndex[t] = [];
      tagIndex[t].push(j);
    }
  }
  _index = entries;
  _tagIndex = tagIndex;
  _indexStats = { indexedDays: Object.keys(daySet).length, indexSize: entries.length };
  return _indexStats;
}

/**
 * 失效跨天全文索引（数据变更时由 main.js _markStorageStatsStale 调用）。
 * 置空 _index/_indexStats、递增构建代际并丢弃 in-flight 构建任务，使下一次
 * searchAll/buildIndex 从头重建；in-flight 旧构建完成后亦不会用陈旧数据覆盖，
 * 保证导入/还原/删除/换根后搜索立即反映最新数据。
 */
function invalidateIndex() {
  _buildGen++;
  _index = null;
  _indexStats = null;
  _tagIndex = null;
  _buildInFlight = null;
}

/**
 * 构建跨天全文索引。
 * force=true 时强制重建；否则命中已构建的模块级缓存。
 * 返回 Promise<{indexedDays, indexSize}>；并发调用共享同一构建任务，绝不 throw。
 */
async function buildIndex(force) {
  if (!force && _index) return _indexStats;
  if (!_buildInFlight) {
    var task = _doBuild().finally(function () { if (_buildInFlight === task) _buildInFlight = null; });
    _buildInFlight = task;
  }
  try {
    return await _buildInFlight;
  } catch (e) {
    // 防御性兜底：构建失败返回空统计（正常路径各来源扫描器已吞掉异常，不会走到这里）
    return { indexedDays: 0, indexSize: 0 };
  }
}

/**
 * 按标签精确过滤（大小写不敏感）。单日去重（一天多条 log 条目只返回一条），
 * 按 dayKey 升序，取前 100 条。返回 [{dayKey, type, title, snippet, matchedField:'tag', score}]。
 */
function _searchByTag(tagQ) {
  var seen = {};
  var results = [];
  // 命中 _tagIndex 预计算映射（构建时一次生成），仅遍历命中标签的条目下标，免全量线性扫描。
  var idxList = (_tagIndex && Object.prototype.hasOwnProperty.call(_tagIndex, tagQ)) ? _tagIndex[tagQ] : null;
  if (idxList) {
    for (var k = 0; k < idxList.length; k++) {
      var e = _index[idxList[k]];
      if (seen[e.dayKey]) continue; // 单日去重
      seen[e.dayKey] = true;
      results.push({
        dayKey: e.dayKey,
        type: e.type,
        title: e.title,
        snippet: '#' + (e.tags || []).join(' #'),
        matchedField: 'tag',
        score: 1
      });
    }
  }
  results.sort(function (a, b) {
    if (a.dayKey !== b.dayKey) return a.dayKey < b.dayKey ? -1 : 1;
    return 0;
  });
  return results.slice(0, TOP_N);
}

/**
 * 跨天全文搜索。两种查询形态：
 *   ① 字符串 query：大小写不敏感子串匹配，命中按 score 降序；
 *   ② 对象 {tag:'xxx'}：精确标签过滤（单日去重，按 dayKey 升序）。
 * 空 query / 非法形态返回 []。返回 Promise<[...]>，绝不 throw。
 */
async function searchAll(query) {
  if (!_index) await buildIndex(false);
  if (!_index) return [];
  // 对象查询：{tag:'xxx'} 精确标签过滤
  if (query && typeof query === 'object' && !Array.isArray(query)) {
    if (typeof query.tag === 'string' && query.tag.trim()) {
      return _searchByTag(query.tag.trim().toLowerCase());
    }
    return [];
  }
  if (typeof query !== 'string' || !query.trim()) return [];
  var q = query.trim().toLowerCase();
  var qLen = q.length;
  var results = [];
  for (var i = 0; i < _index.length; i++) {
    var hit = _scoreEntry(_index[i], q, qLen);
    if (hit.score <= 0) continue;
    results.push({
      dayKey: _index[i].dayKey,
      type: _index[i].type,
      title: _index[i].title,
      snippet: hit.snippet,
      matchedField: hit.matchedField,
      score: hit.score
    });
  }
  // score 降序；同分按 dayKey 升序保证结果确定性
  results.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    if (a.dayKey !== b.dayKey) return a.dayKey < b.dayKey ? -1 : 1;
    return 0;
  });
  return results.slice(0, TOP_N);
}

module.exports = { buildIndex, searchAll, invalidateIndex };
