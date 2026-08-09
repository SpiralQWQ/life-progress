// customize.js — 通用自定义层（项目别名 / 分类覆盖 / 块时间覆盖 / 每日标签）
//
// 其它 3 个模块（日志详情页 / 导出 / 周报等）依赖本模块的导出 API，契约必须精确匹配：
//   loadOverrides / applyToSummaries / applyToLog / getDayTags / setOverride / maskSensitive
//
// 数据落盘于 <dataRoot>/user-custom/<kind>.json（目录 = path.join(C.LOG_DETAIL_DIR, '..', 'user-custom')，
// 即与 log-details 同级兄弟目录，dataRoot 运行时切换后自动跟随，因此所有路径实时求值、不缓存；
// loadOverrides 仅对合并结果做 ~500ms 短 TTL 缓存（以解析路径为键），setOverride 写盘成功后强制失效，绝不长期缓存陈旧数据）。
//
// 容错铁律：读取文件缺失 / JSON 损坏一律返回全空结构，绝不 throw、绝不影响主流程；
// applyToSummaries / applyToLog 返回深拷贝，绝不修改调用方传入的原始数据。
// 本模块不 require('../main')，如需 log-details 只能自行用 fs 读
// path.join(C.LOG_DETAIL_DIR, dayKey + '.json')。

var path = require('path');
var fs = require('fs');
var fsp = fs.promises;
var C = require('../config');
var helpers = require('./helpers'); // helpers.js 位于 services/ 目录（summary.js / analytics.js 同用 ./helpers）

// setOverride 允许写入的 kind 白名单（与 user-custom 目录下的文件名一一对应）
var ALLOWED_KINDS = ['projectAliases', 'categoryByProject', 'categoryByBlock', 'timeOverrides', 'tagsByDay'];

// ── 路径与容错读取 ──

// 用户自定义数据根目录：dataRoot/user-custom（由 C.LOG_DETAIL_DIR 反推的兄弟目录）。
// 每次调用实时求值，dataRoot 运行时切换后自动跟随，绝不硬编码绝对路径。
function userCustomDir() {
  return path.join(C.LOG_DETAIL_DIR, '..', 'user-custom');
}

// 容错读取单个 kind 文件：缺失 / JSON 损坏 / 非对象一律回退 fallback（默认 {}），绝不 throw。
// 文件尚未创建（ENOENT）属预期状态，静默回退；仅 JSON 损坏等真实异常才记日志，避免每次读取刷屏。
function readKind(kind, fallback) {
  var p = path.join(userCustomDir(), kind + '.json');
  try {
    return fsp.readFile(p, 'utf-8').then(function (raw) {
      var obj = JSON.parse(raw);
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) return obj;
      console.error('[customize.readKind] 内容非对象，回退空结构', p);
      return fallback;
    }).catch(function (e) {
      if (!(e && e.code === 'ENOENT')) {
        console.error('[customize.readKind] 读取失败，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
      }
      return fallback;
    });
  } catch (e) {
    console.error('[customize.readKind] 读取异常，回退空结构', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return Promise.resolve(fallback);
  }
}

// 深拷贝（JSON 往返，与代码库其它模块一致）；序列化失败返回 null，由调用方兜底，绝不返回原始引用。
function deepClone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
}

// 提取纯对象：非对象 / null / 数组一律回退空对象。
function asObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

// 项目别名映射：raw → canonical；无映射时原样返回。
function applyAlias(aliases, proj) {
  if (typeof proj !== 'string') return proj;
  return typeof aliases[proj] === 'string' && aliases[proj] ? aliases[proj] : proj;
}

// ── 读取全部覆盖项（单一来源，短 TTL 缓存） ──

// 返回 { projectAliases, categoryByProject, categoryByBlock, timeOverrides, tagsByDay }
// 任一文件缺失 / 损坏 → 对应字段为空对象。
//
// 性能：热路径（applyToSummaries / applyToLog / 60s tray 刷新 / 日志详情渲染）频繁调用本函数，
// 无缓存时每次触发 5 次磁盘读取。这里以 userCustomDir() 解析路径为键缓存合并结果 Promise：
// TTL 内并发/连续调用共享同一批磁盘读取；dataRoot 运行时切换后解析路径变化 → 新键自动生效；
// setOverride() 写盘成功后调用 invalidateOverrideCache() 强制失效，保证写入立即可见。
var OVERRIDE_CACHE_TTL_MS = 500;
var overrideCache = {}; // { pathKey: { ts: number, promise: Promise } }

function invalidateOverrideCache() {
  overrideCache = {};
}

function loadOverrides() {
  var key = userCustomDir();
  var now = Date.now();
  var entry = overrideCache[key];
  if (entry && now - entry.ts < OVERRIDE_CACHE_TTL_MS) {
    return entry.promise;
  }
  var promise = Promise.all([
    readKind('projectAliases', {}),
    readKind('categoryByProject', {}),
    readKind('categoryByBlock', {}),
    readKind('timeOverrides', {}),
    readKind('tagsByDay', {})
  ]).then(function (arr) {
    return {
      projectAliases: arr[0],
      categoryByProject: arr[1],
      categoryByBlock: arr[2],
      timeOverrides: arr[3],
      tagsByDay: arr[4]
    };
  });
  overrideCache[key] = { ts: now, promise: promise };
  return promise;
}

// ── 应用到摘要块 / 日志详情页副本 ──

// applyToSummaries(summaries) → Promise<副本>：
//   - project 换成 canonical 别名；
//   - 分类覆盖：categoryByBlock[block] 块级优先，其次 categoryByProject[canonical]/[raw]；
//   - 逐块并入当日 tags / notes（tagsByDay[dayKey]，dayKey = block 前 10 位）。
// 返回深拷贝，原始 summaries 绝不被修改。
function applyToSummaries(summaries) {
  return loadOverrides().then(function (ov) {
    var aliases = asObj(ov.projectAliases);
    var catByProj = asObj(ov.categoryByProject);
    var catByBlock = asObj(ov.categoryByBlock);
    var tagsByDay = asObj(ov.tagsByDay);
    // 性能修复（redundant-compute）：原 deepClone 对整块数组做 JSON.stringify+parse 全量深拷贝，
    // 热力图 84 天聚合等场景每调一次 applyToSummaries 就整段序列化反序列化一次（开销 O(总字节)，
    // 占热路径绝对主导）。本函数只改写块自身的标量字段（project/category/tags/notes），从不原地
    // 修改嵌套 software，因此改为块级浅拷贝（每块新对象 + software 数组新拷贝）即可满足「返回副本、
    // 绝不修改调用方原始数据」契约，代价降到 O(块数)。loadSummaries 返回的缓存块已 deep-freeze，
    // 浅拷贝出的新对象不可被复用去污染缓存；software 复制避免与输入共享可变引用。
    if (!Array.isArray(summaries)) return [];
    var out = summaries.map(function (src) {
      if (!src || typeof src !== 'object') return src;
      var b = Object.assign({}, src);
      if (Array.isArray(b.software)) b.software = b.software.slice();
      return b;
    });
    for (var i = 0; i < out.length; i++) {
      var b = out[i];
      if (!b || typeof b !== 'object') continue;
      var rawProj = typeof b.project === 'string' ? b.project : '';
      var canonical = applyAlias(aliases, rawProj);
      b.project = canonical;
      // 分类覆盖：块级优先，其次项目级（先 canonical，再退回 raw）
      if (typeof b.block === 'string' && typeof catByBlock[b.block] === 'string') {
        b.category = catByBlock[b.block];
      } else if (canonical && typeof catByProj[canonical] === 'string') {
        b.category = catByProj[canonical];
      } else if (rawProj && typeof catByProj[rawProj] === 'string') {
        b.category = catByProj[rawProj];
      }
      // 逐块并入当日 tags / notes
      if (typeof b.block === 'string') {
        var day = tagsByDay[b.block.substring(0, 10)];
        if (day && typeof day === 'object') {
          if (Array.isArray(day.tags)) b.tags = day.tags.slice();
          if (typeof day.notes === 'string') b.notes = day.notes;
        }
      }
    }
    return out;
  });
}

// applyToLog(log) → Promise<副本>：sections / bullets 的 project 应用别名
// （section.dominantProject、bullet.project，并同步刷新由 dominantProject 派生的 title / autoSummary 前缀）。
// 返回深拷贝，原始 log 绝不被修改。
function applyToLog(log) {
  return loadOverrides().then(function (ov) {
    var aliases = asObj(ov.projectAliases);
    var out = deepClone(log);
    if (!out || typeof out !== 'object') return out;
    if (Array.isArray(out.sections)) {
      for (var i = 0; i < out.sections.length; i++) {
        var s = out.sections[i];
        if (!s || typeof s !== 'object') continue;
        var oldDom = typeof s.dominantProject === 'string' ? s.dominantProject : '';
        var newDom = applyAlias(aliases, s.dominantProject);
        if (typeof newDom === 'string') {
          s.dominantProject = newDom;
          if (oldDom && newDom !== oldDom) {
            // title / autoSummary 由 dominantProject 派生的前缀，仅替换首个出现处
            if (typeof s.title === 'string') s.title = s.title.replace(oldDom, newDom);
            if (typeof s.autoSummary === 'string') s.autoSummary = s.autoSummary.replace(oldDom, newDom);
          }
        }
        if (Array.isArray(s.bullets)) {
          for (var j = 0; j < s.bullets.length; j++) {
            var b = s.bullets[j];
            if (b && typeof b === 'object' && typeof b.project === 'string') {
              b.project = applyAlias(aliases, b.project);
            }
          }
        }
      }
    }
    return out;
  });
}

// ── 每日标签 ──

// getDayTags(dayKey) → Promise<{tags: [], notes: ''}>；无标签返回空结构，绝不 throw。
// 只读 tagsByDay.json 单个文件，不再走全量 loadOverrides（每次调用省 4 次磁盘读取）。
function getDayTags(dayKey) {
  return readKind('tagsByDay', {}).then(function (tagsByDay) {
    var day = asObj(tagsByDay)[dayKey];
    if (day && typeof day === 'object') {
      return {
        tags: Array.isArray(day.tags) ? day.tags.slice() : [],
        notes: typeof day.notes === 'string' ? day.notes : ''
      };
    }
    return { tags: [], notes: '' };
  });
}

// ── 写入覆盖项 ──

// setOverride(kind, key, value) → Promise<{ok:true}>，原子写盘到 <dataRoot>/user-custom/<kind>.json。
// kind ∈ projectAliases|categoryByProject|categoryByBlock|timeOverrides|tagsByDay；
// value 为 null/undefined 时删除该 key（仍返回 ok:true）；写入失败返回 {ok:false, reason}。
function setOverride(kind, key, value) {
  if (ALLOWED_KINDS.indexOf(kind) === -1) return Promise.resolve({ ok: false, reason: 'invalid_kind' });
  if (typeof key !== 'string' || !key) return Promise.resolve({ ok: false, reason: 'invalid_key' });
  var p = path.join(userCustomDir(), kind + '.json');
  // 共享 helpers.updateJsonFile：mkdir → withFileLock(read-modify-write) → 原子写盘 → {ok}，
  // 锁键 = 目标文件路径，同一文件并发写入排队执行，防止两个 IPC 写入读旧态后静默覆盖（丢失更新）。
  return helpers.updateJsonFile(p, function () { return readKind(kind, {}); }, function (obj) {
    if (value === null || value === undefined) {
      delete obj[key];
    } else {
      obj[key] = value;
    }
    return { data: obj, result: { ok: true } };
  }, 'customize.setOverride').then(function (res) {
    if (res && res.ok) invalidateOverrideCache(); // 写入成功 → 立即失效 loadOverrides 缓存，保证后续读取拿到新值
    return res;
  });
}

// ── 隐私打码（导出用） ──

// maskSensitive(text) → string：手机号 / 银行卡号 / 身份证号 / 邮箱 正则打码为 ***。
// 顺序（与 config.js DEFAULT_PII_PATTERNS 一致，保证导出与云端清洗口径统一）：
//   18 位身份证 → 16 位卡号（含每 4 位空格/横杠分组）→ 15 位身份证 → 手机号 →
//   手机号(3-4-4 分隔) → 座机 → 邮箱。
// 长数字串必须优先整体打码：若 16 位卡号先被手机号正则吞掉会残留卡号其余位；
// 18 位身份证先于 16 位卡号，否则卡号正则只吞前 16 位、残留末 2 位。
function maskSensitive(text) {
  if (text === undefined || text === null) return '';
  var s = String(text);
  // 身份证号（18 位，末位数字或 X）
  s = s.replace(/\d{17}[\dXx]/g, '***');
  // 16 位银行卡号（每 4 位可含一个空格或横杠分隔）
  s = s.replace(/(?:\d[ -]?){16}/g, '***');
  // 身份证号（15 位；置于卡号之后，避免在长数字串内部先拆碎）
  s = s.replace(/\d{15}/g, '***');
  // 手机号：1[3-9] 开头，共 11 位
  s = s.replace(/1[3-9]\d{9}/g, '***');
  // 手机号（3-4-4 分隔写法）
  s = s.replace(/1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}/g, '***');
  // 座机（区号 3-4 位 + 7-8 位，可含 -/空格）
  s = s.replace(/0\d{2,3}[\s-]?\d{7,8}/g, '***');
  // 邮箱
  s = s.replace(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, '***');
  return s;
}

module.exports = { loadOverrides, applyToSummaries, applyToLog, getDayTags, setOverride, maskSensitive };
