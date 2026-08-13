// kanban.js — 看板视图 (P2)
//
// 借鉴 SiYuan / AppFlowy / Focalboard 思路：看板 = 同一份数据的多视图纯前端投影。
// 本模块从现有 summaries / log-details JSON 聚合出「日条目」，不写回任何源数据（零存储迁移）。
// 列 = 项目 / 分类 / 标签；卡片 = 日条目。分组键由拖拽覆盖（override）调整，与源数据解耦。
//
// 数据落盘于 <dataRoot>/user-custom/views.json（目录 = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom')，
// 与 customize.js / goals.js 同目录、不同文件；dataRoot 运行时切换后自动跟随，因此路径实时求值、不缓存）。
//   { "active": "视图名", "views": { "视图名": 看板配置 }, "overrides": { "yyyy-MM-dd": { "project": "...", "category": "..." } } }
//   overrides = 卡片拖拽产生的分组键覆盖：project / category 字段，dayKey → 新值；值清空即删除覆盖。
//
// 容错铁律（与 customize.js / goals.js / tags.js 一致）：
//   读取缺失 / JSON 损坏 / 结构不符一律回退全空结构，绝不 throw、绝不影响主流程；
//   单日聚合失败一律跳过或回退空条目，绝不 throw。
// 本模块不 require('../main') 与 './analytics'，只依赖 config + helpers + summary + customize + tags。
//
// 契约（对应 main.js _kanbanHandlers 与 preload.js CMD_WHITELIST）：
//   listViews()      → Promise<{ views, active, overrides, templates }>
//   saveView(name, config) → Promise<{ok}>（写入并置为 active）
//   deleteView(name) → Promise<{ok}>（幂等；删除 active 视图后 active 置空）
//   setOverride(dayKey, field, value) → Promise<{ok}>（field ∈ project|category；value 空串=清除）
//   getDayEntries(fromDay, toDay) → Promise<{ok, from, to, days:[dayEntry]}>
//       dayEntry = { dayKey, project, category, tags, blocks, records, description, hasLog, logNotes }

var path = require('path');
var fsp = require('fs').promises;
var C = require('../config');
var helpers = require('./helpers');       // _atomicWriteJson / _sanitizeError / withFileLock / rangeDayKeys
var summary = require('./summary');       // loadSummaries
var customize = require('./customize');   // applyToSummaries（别名 / 分类覆盖 / 当日标签）
var tags = require('./tags');             // sanitizeTag（标签白名单清洗口径一致）

var MAX_RANGE_DAYS = 366;     // 看板最大日期范围（天）：一年历史全量可查（原先 90 天会截断用户查看完整历史）。
                              // 防失控不再靠硬截断，而是由 helpers.mapLimit 有界并发（DEFAULT_BATCH_CONCURRENCY=8）
                              // 把 366 天的逐日聚合限制为 O(8) 并行读盘——极端输入仍被 max 封顶，但正常一年内范围全量返回。
var DEFAULT_RANGE_DAYS = 14;  // 默认日期范围
var DEFAULT_GROUP = 'project';
var ALLOWED_GROUP = ['project', 'category', 'tag'];
var ALLOWED_SORT = ['day', 'name', 'blocks', 'records'];
var ALLOWED_TEMPLATE = ['projects', 'calendar', 'goals'];

// 预置板模板（只读常量，供 renderer 展示与一键应用；不自动落盘，用户保存后才成为命名视图）。
//   projects = 项目任务（按项目分列，按活跃块数排序）
//   calendar = 内容日历（按分类分列，按日期排序，范围拉长到 30 天）
//   goals    = 个人目标（按标签分列，按日期排序）
var TEMPLATES = [
  { id: 'projects', name: '项目任务', icon: '🗂',
    config: { groupBy: 'project', sortBy: 'blocks', order: 'desc', rangeDays: 14, template: 'projects' } },
  { id: 'calendar', name: '内容日历', icon: '📅',
    config: { groupBy: 'category', sortBy: 'day', order: 'desc', rangeDays: 30, template: 'calendar' } },
  { id: 'goals', name: '个人目标', icon: '🎯',
    config: { groupBy: 'tag', sortBy: 'day', order: 'desc', rangeDays: 14, template: 'goals' } }
];

// ── 路径与容错读取 ──

// views.json 文件路径：dataRoot/user-custom/views.json（由 C.LOG_DETAIL_DIR 反推的兄弟目录）。
// 每次调用实时求值，dataRoot 运行时切换后自动跟随，绝不硬编码绝对路径。
function viewsFile() {
  return path.join(C.LOG_DETAIL_DIR, '..', 'user-custom', 'views.json');
}

// 容错读取 views.json 原始对象：缺失 / JSON 损坏 / 非对象一律回退 {}，绝不 throw。
// 文件尚未创建（ENOENT）属预期状态，静默回退；仅 JSON 损坏等真实异常才记日志。
function readViews() {
  var p = viewsFile();
  try {
    return fsp.readFile(p, 'utf-8').then(function (raw) {
      var obj;
      try { obj = JSON.parse(raw); } catch (e) {
        console.error('[kanban.readViews] JSON 损坏，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
        return {};
      }
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) return obj;
      console.error('[kanban.readViews] 内容非对象，回退空结构', p);
      return {};
    }).catch(function (e) {
      if (!(e && e.code === 'ENOENT')) {
        console.error('[kanban.readViews] 读取失败，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      }
      return {};
    });
  } catch (e) {
    console.error('[kanban.readViews] 读取异常，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return Promise.resolve({});
  }
}

// 深拷贝（JSON 往返）；序列化失败返回 null，由调用方兜底，绝不返回原始引用。
function deepClone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
}

// ── 结构规范化（读取的视图/覆盖/过滤一律回退默认值，绝不污染返回结构） ──

function normalizeFilters(f) {
  var src = (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
  return {
    project: (typeof src.project === 'string') ? src.project : '',
    category: (typeof src.category === 'string') ? src.category : '',
    tag: (typeof src.tag === 'string') ? src.tag : '',
    text: (typeof src.text === 'string') ? src.text : ''
  };
}

function normalizeViewConfig(v) {
  var config = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  var groupBy = (ALLOWED_GROUP.indexOf(config.groupBy) !== -1) ? config.groupBy : DEFAULT_GROUP;
  var sortBy = (ALLOWED_SORT.indexOf(config.sortBy) !== -1) ? config.sortBy : 'day';
  var rangeDays = DEFAULT_RANGE_DAYS;
  if (typeof config.rangeDays === 'number' && isFinite(config.rangeDays) && config.rangeDays > 0) {
    rangeDays = Math.min(MAX_RANGE_DAYS, Math.floor(config.rangeDays));
  }
  var template = (ALLOWED_TEMPLATE.indexOf(config.template) !== -1) ? config.template : '';
  return {
    groupBy: groupBy,
    sortBy: sortBy,
    order: (config.order === 'asc') ? 'asc' : 'desc',
    rangeDays: rangeDays,
    template: template,
    filters: normalizeFilters(config.filters)
  };
}

function normalizeOverrides(ov) {
  var src = (ov && typeof ov === 'object' && !Array.isArray(ov)) ? ov : {};
  var out = {};
  for (var dk in src) {
    if (!Object.prototype.hasOwnProperty.call(src, dk)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
    var v = src[dk];
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    var entry = {};
    if (typeof v.project === 'string' && v.project) entry.project = v.project;
    if (typeof v.category === 'string' && v.category) entry.category = v.category;
    if (Object.keys(entry).length) out[dk] = entry;
  }
  return out;
}

// ── 读取视图列表 ──

// listViews() → Promise<{ views, active, overrides, templates }>：
//   views     = { 视图名: 规范化看板配置 }
//   active    = 当前激活视图名（不存在/为空则 ''）
//   overrides = { dayKey: { project?, category? } }（拖拽分组键覆盖）
//   templates = 预置板模板数组（只读）
function listViews() {
  return readViews().then(function (store) {
    var views = {};
    var rawViews = (store && typeof store.views === 'object' && !Array.isArray(store.views)) ? store.views : {};
    for (var name in rawViews) {
      if (!Object.prototype.hasOwnProperty.call(rawViews, name)) continue;
      var v = rawViews[name];
      if (!v || typeof v !== 'object') continue;
      views[name] = normalizeViewConfig(v);
    }
    var active = (typeof store.active === 'string' && store.active && Object.prototype.hasOwnProperty.call(views, store.active)) ? store.active : '';
    return {
      views: views,
      active: active,
      overrides: normalizeOverrides(store.overrides),
      templates: deepClone(TEMPLATES) || []
    };
  });
}

// ── 写入 / 删除视图 ──

// saveView(name, config) → Promise<{ok:true}>：name 为视图名（trim 后 ≤40 字符），
// config 经 normalizeViewConfig 规范化后写入 views[name] 并置为 active；原子写盘。
function saveView(name, config) {
  if (typeof name !== 'string') return Promise.resolve({ ok: false, reason: 'invalid_name' });
  var cleanName = name.trim();
  if (!cleanName || cleanName.length > 40) return Promise.resolve({ ok: false, reason: 'invalid_name' });
  var normalized = normalizeViewConfig(config);
  var p = viewsFile();
  // 共享 helpers.updateJsonFile：mkdir → withFileLock(read-modify-write) → 原子写盘 → {ok}，
  // 锁键 = views.json 路径，saveView / deleteView / setOverride 并发 IPC 排队执行，防止丢失更新。
  return helpers.updateJsonFile(p, readViews, function (store) {
    if (!store.views || typeof store.views !== 'object' || Array.isArray(store.views)) store.views = {};
    store.views[cleanName] = normalized;
    store.active = cleanName;
    if (store.overrides === undefined) store.overrides = {};
    return { data: store, result: { ok: true } };
  }, 'kanban.saveView');
}

// deleteView(name) → Promise<{ok:true}>：按名删除视图；视图不存在视为删除成功（幂等）。
// 删除的是当前 active 视图时 active 置空。
function deleteView(name) {
  if (typeof name !== 'string' || !name) return Promise.resolve({ ok: false, reason: 'invalid_name' });
  var p = viewsFile();
  return helpers.updateJsonFile(p, readViews, function (store) {
    var views = (store && typeof store.views === 'object' && !Array.isArray(store.views)) ? store.views : {};
    if (!Object.prototype.hasOwnProperty.call(views, name)) return { skip: { ok: true } };
    delete views[name];
    if (store.active === name) store.active = '';
    return { data: store, result: { ok: true } };
  }, 'kanban.deleteView');
}

// ── 拖拽分组键覆盖 ──

// setOverride(dayKey, field, value) → Promise<{ok:true}>：
//   field ∈ project|category；value 为非空字符串时写入覆盖，否则清除该字段；
//   某 dayKey 两字段均清空后整体删除该条目。原子写盘（含创建目录）。
function setOverride(dayKey, field, value) {
  if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return Promise.resolve({ ok: false, reason: 'invalid_dayKey' });
  if (field !== 'project' && field !== 'category') return Promise.resolve({ ok: false, reason: 'invalid_field' });
  var cleanValue = (typeof value === 'string') ? value.trim() : '';
  var p = viewsFile();
  return helpers.updateJsonFile(p, readViews, function (store) {
    if (!store.overrides || typeof store.overrides !== 'object' || Array.isArray(store.overrides)) store.overrides = {};
    var entry = store.overrides[dayKey];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) entry = {};
    if (cleanValue) entry[field] = cleanValue;
    else delete entry[field];
    if (Object.keys(entry).length) store.overrides[dayKey] = entry;
    else delete store.overrides[dayKey];
    if (store.views === undefined) store.views = {};
    return { data: store, result: { ok: true } };
  }, 'kanban.setOverride');
}

// ── 日条目聚合（纯投影，零存储迁移） ──

// 统计对象中出现次数最多的 key；空对象回退默认值（项目/分类默认「未知」）。
function dominantKey(counts, fallback) {
  var best = '', bestN = 0;
  for (var k in counts) {
    if (!Object.prototype.hasOwnProperty.call(counts, k)) continue;
    var n = counts[k];
    if (n > bestN) { bestN = n; best = k; }
  }
  return best || fallback;
}

// 容错读取当日日志详情元数据：{ hasLog, tags, userNotes }。
// 缺失 / 损坏一律回退全空结构，绝不 throw；仅真实异常才记日志。
function readLogMeta(dayKey) {
  var DIRENC = require('./dir-encrypt'); // 目录级可选 AES-GCM 加密（P3）：日志详情读取透明解密
  var p = path.join(C.LOG_DETAIL_DIR, dayKey + '.json');
  try {
    return DIRENC.readJson(p).then(function (r) {
      var d = r.value;
      if (!d || typeof d !== 'object' || Array.isArray(d)) return { hasLog: false, tags: [], userNotes: '' };
      var tagList = Array.isArray(d.tags) ? d.tags.filter(function (t) { return typeof t === 'string' && t; }) : [];
      return {
        hasLog: true,
        tags: tagList,
        userNotes: (typeof d.userNotes === 'string') ? d.userNotes : ''
      };
    }).catch(function (e) {
      if (!(e && e.code === 'ENOENT')) {
        console.error('[kanban.readLogMeta] 读取失败', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      }
      return { hasLog: false, tags: [], userNotes: '' };
    });
  } catch (e) {
    console.error('[kanban.readLogMeta] 读取异常', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return Promise.resolve({ hasLog: false, tags: [], userNotes: '' });
  }
}

// loadDayEntry(dayKey, overrides) → Promise<dayEntry>：
//   聚合当日 summaries（经 customize 别名/分类/标签覆盖）+ log-details 元数据为日条目。
//   单日聚合失败一律回退空条目，绝不 throw、绝不影响其它日期。
function loadDayEntry(dayKey, overrides) {
  return summary.loadSummaries(dayKey).then(function (raw) {
    return customize.applyToSummaries(raw).then(function (sums) {
      var projectCounts = {}, categoryCounts = {}, tagSet = {};
      var blocks = 0, records = 0;
      var descParts = [];
      var list = Array.isArray(sums) ? sums : [];
      for (var i = 0; i < list.length; i++) {
        var s = list[i];
        if (!s || typeof s !== 'object') continue;
        blocks++;
        var rc = Number(s.recordCount);
        if (isFinite(rc) && rc > 0) records += rc;
        var proj = (typeof s.project === 'string' && s.project) ? s.project : '未知';
        var cat = (typeof s.category === 'string' && s.category) ? s.category : '未知';
        projectCounts[proj] = (projectCounts[proj] || 0) + 1;
        categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
        if (Array.isArray(s.tags)) {
          for (var t = 0; t < s.tags.length; t++) {
            var tag = tags.sanitizeTag(s.tags[t]);
            if (tag) tagSet[tag] = true;
          }
        }
        if (typeof s.description === 'string' && s.description) descParts.push(s.description);
      }
      var project = dominantKey(projectCounts, '未知');
      var category = dominantKey(categoryCounts, '未知');
      // 应用拖拽覆盖（若有）：覆盖优先于源数据主导值，不改动源 JSON。
      var ov = (overrides && overrides[dayKey]) || {};
      if (typeof ov.project === 'string' && ov.project) project = ov.project;
      if (typeof ov.category === 'string' && ov.category) category = ov.category;
      return readLogMeta(dayKey).then(function (meta) {
        var allTags = [];
        var seen = {};
        for (var ti = 0; ti < meta.tags.length; ti++) {
          var cleanTag = tags.sanitizeTag(meta.tags[ti]);
          if (cleanTag && !seen[cleanTag]) { seen[cleanTag] = true; allTags.push(cleanTag); }
        }
        for (var key in tagSet) {
          if (Object.prototype.hasOwnProperty.call(tagSet, key) && !seen[key]) { seen[key] = true; allTags.push(key); }
        }
        return {
          dayKey: dayKey,
          project: project,
          category: category,
          tags: allTags,
          blocks: blocks,
          records: records,
          description: descParts.join(' / ') || '',
          hasLog: meta.hasLog,
          logNotes: meta.userNotes || ''
        };
      });
    });
  }).catch(function (e) {
    console.error('[kanban.loadDayEntry] 聚合失败', dayKey, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return { dayKey: dayKey, project: '未知', category: '未知', tags: [], blocks: 0, records: 0, description: '', hasLog: false, logNotes: '' };
  });
}

// getDayEntries(fromDay, toDay) → Promise<{ok, from, to, days:[dayEntry]}>：
//   对日期范围（含端点，上限 MAX_RANGE_DAYS 天）逐日聚合；单日失败回退空条目。
//   非法入参 / 空范围回退 {days: []}，绝不 throw。
function getDayEntries(fromDay, toDay) {
  var from = (typeof fromDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fromDay)) ? fromDay : '';
  var to = (typeof toDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(toDay)) ? toDay : '';
  if (!from || !to) return Promise.resolve({ ok: true, from: from, to: to, days: [] });
  // from>to 时自动对调（镜像 export.js _rangeInfo），返回对调后的 from/to，避免静默空板。
  if (String(from) > String(to)) { var t = from; from = to; to = t; }
  var dkList = helpers.rangeDayKeys(from, to);
  if (!dkList || !dkList.length) return Promise.resolve({ ok: true, from: from, to: to, days: [] });
  // 上限 MAX_RANGE_DAYS 天（一年历史全量可查）：仅对超一年（病态/超大输入）做硬截断；
  // 一年内范围不再截断，改为 helpers.mapLimit 有界并发逐日聚合，避免 Promise.all 一次性
  // 并发数千次 loadDayEntry 读盘（文件描述符/内存耗尽）——资源占用 O(8) 而非 O(range)。
  var truncated = false;
  if (dkList.length > MAX_RANGE_DAYS) {
    // 保留最近 N 天（镜像 export.js _rangeInfo：slice(len-MAX)）；勿用 slice(0, MAX) 保留最旧 N 天、
    // 静默丢弃最近一年——看板是当前/近期工作的视图，两处枚举器必须一致。
    dkList = dkList.slice(Math.max(0, dkList.length - MAX_RANGE_DAYS));
    to = dkList[dkList.length - 1];
    truncated = true;
  }
  return readViews().then(function (store) {
    var overrides = normalizeOverrides(store.overrides);
    return helpers.mapLimit(dkList, helpers.DEFAULT_BATCH_CONCURRENCY, function (dk) {
      return loadDayEntry(dk, overrides);
    }).then(function (days) {
      // 只保留有活动数据（≥1 个 summary 块）的日条目：无数据日不构成看板卡片（去噪）。
      var filtered = [];
      for (var i = 0; i < days.length; i++) {
        if (days[i] && (Number(days[i].blocks) || 0) > 0) filtered.push(days[i]);
      }
      return { ok: true, from: from, to: to, days: filtered, truncated: truncated };
    });
  }).catch(function (e) {
    console.error('[kanban.getDayEntries] 读取覆盖失败', helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return { ok: true, from: from, to: to, days: [] };
  });
}

module.exports = { listViews, saveView, deleteView, setOverride, getDayEntries, TEMPLATES, MAX_RANGE_DAYS };
