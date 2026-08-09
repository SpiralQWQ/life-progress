// statviews.js — 多维统计命名视图 (P2)
//
// 借鉴 kanban.js 的 views.json 模式：命名视图 = 分组 + 筛选条件的持久化投影，零数据迁移。
// 数据落盘于 <dataRoot>/user-custom/statviews.json（目录 = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom')，
// 与 kanban 的 views.json 同目录、独立文件，避免 schema 碰撞；dataRoot 运行时切换后自动跟随，
// 因此路径实时求值、不缓存）。
//   { "active": "视图名", "views": { "视图名": { groupBy, rangeDays, from, to, filters } } }
//   filters = { project, category, tag, text }（空串 = 不过滤）
//
// 容错铁律（与 kanban.js / customize.js / goals.js 一致）：读取缺失 / JSON 损坏 / 结构不符
// 一律回退全空结构，绝不 throw、绝不影响主流程；写入失败返回 {ok:false} 不抛异常。
// 本模块不 require('../main') 与 './analytics'，只依赖 config + helpers。
//
// 契约（对应 main.js _statsMultidimHandlers 与 preload.js CMD_WHITELIST）：
//   listViews()            → Promise<{ views, active }>
//   saveView(name, config) → Promise<{ok}>（写入并置为 active）
//   deleteView(name)       → Promise<{ok}>（幂等；删除 active 视图后 active 置空）

var path = require('path');
var fsp = require('fs').promises;
var C = require('../config');
var helpers = require('./helpers');

var ALLOWED_GROUP = ['project', 'category', 'tag', 'day', 'week', 'month'];
var MAX_RANGE_DAYS = 366;
var DEFAULT_RANGE_DAYS = 30;
var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── 路径与容错读取 ──

// statviews.json 文件路径：dataRoot/user-custom/statviews.json（由 C.LOG_DETAIL_DIR 反推的兄弟目录）。
// 每次调用实时求值，dataRoot 运行时切换后自动跟随，绝不硬编码绝对路径。
function viewsFile() {
  return path.join(C.LOG_DETAIL_DIR, '..', 'user-custom', 'statviews.json');
}

// 容错读取 statviews.json 原始对象：缺失 / JSON 损坏 / 非对象一律回退 {}，绝不 throw。
function readViews() {
  var p = viewsFile();
  try {
    return fsp.readFile(p, 'utf-8').then(function (raw) {
      var obj;
      try { obj = JSON.parse(raw); } catch (e) {
        console.error('[statviews.readViews] JSON 损坏，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
        return {};
      }
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) return obj;
      console.error('[statviews.readViews] 内容非对象，回退空结构', p);
      return {};
    }).catch(function (e) {
      if (!(e && e.code === 'ENOENT')) {
        console.error('[statviews.readViews] 读取失败，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      }
      return {};
    });
  } catch (e) {
    console.error('[statviews.readViews] 读取异常，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return Promise.resolve({});
  }
}

// ── 结构规范化（读取的视图/过滤一律回退默认值，绝不污染返回结构） ──

function normalizeFilters(f) {
  var src = (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
  return {
    project: (typeof src.project === 'string') ? src.project : '',
    category: (typeof src.category === 'string') ? src.category : '',
    tag: (typeof src.tag === 'string') ? src.tag : '',
    text: (typeof src.text === 'string') ? src.text : ''
  };
}

function normalizeConfig(v) {
  var c = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  var groupBy = (ALLOWED_GROUP.indexOf(c.groupBy) !== -1) ? c.groupBy : 'day';
  var rangeDays = DEFAULT_RANGE_DAYS;
  if (typeof c.rangeDays === 'number' && isFinite(c.rangeDays) && c.rangeDays > 0) {
    rangeDays = Math.min(MAX_RANGE_DAYS, Math.floor(c.rangeDays));
  }
  var from = (typeof c.from === 'string' && DATE_RE.test(c.from)) ? c.from : '';
  var to = (typeof c.to === 'string' && DATE_RE.test(c.to)) ? c.to : '';
  return { groupBy: groupBy, rangeDays: rangeDays, from: from, to: to, filters: normalizeFilters(c.filters) };
}

// ── 读取视图列表 ──

// listViews() → Promise<{ views, active }>：
//   views  = { 视图名: 规范化统计配置 }
//   active = 当前激活视图名（不存在/为空则 ''）
function listViews() {
  return readViews().then(function (store) {
    var views = {};
    var raw = (store && typeof store.views === 'object' && !Array.isArray(store.views)) ? store.views : {};
    for (var name in raw) {
      if (!Object.prototype.hasOwnProperty.call(raw, name)) continue;
      var v = raw[name];
      if (!v || typeof v !== 'object') continue;
      views[name] = normalizeConfig(v);
    }
    var active = (typeof store.active === 'string' && store.active && Object.prototype.hasOwnProperty.call(views, store.active)) ? store.active : '';
    return { views: views, active: active };
  });
}

// ── 写入 / 删除视图 ──

// saveView(name, config) → Promise<{ok:true}>：name 为视图名（trim 后 ≤40 字符），
// config 经 normalizeConfig 规范化后写入 views[name] 并置为 active；原子写盘。
function saveView(name, config) {
  if (typeof name !== 'string') return Promise.resolve({ ok: false, reason: 'invalid_name' });
  var cleanName = name.trim();
  if (!cleanName || cleanName.length > 40) return Promise.resolve({ ok: false, reason: 'invalid_name' });
  var normalized = normalizeConfig(config);
  var p = viewsFile();
  // 共享 helpers.updateJsonFile：mkdir → withFileLock(read-modify-write) → 原子写盘 → {ok}，
  // 锁键 = 文件路径，saveView / deleteView 并发 IPC 排队执行，防止丢失更新。
  return helpers.updateJsonFile(p, readViews, function (store) {
    if (!store.views || typeof store.views !== 'object' || Array.isArray(store.views)) store.views = {};
    store.views[cleanName] = normalized;
    store.active = cleanName;
    return { data: store, result: { ok: true } };
  }, 'statviews.saveView');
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
  }, 'statviews.deleteView');
}

module.exports = { listViews, saveView, deleteView, normalizeConfig, MAX_RANGE_DAYS };
