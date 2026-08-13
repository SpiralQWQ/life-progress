// tags.js — 自由标签：白名单清洗 / 三级读写（天·段·条）/ 重组合并保留
//
// 借鉴 Logseq / Joplin 标签体系思路：标签作为可选 tags:[] 数组字段，直接内嵌在
// 数据 JSON 中（日志详情 log-details/<dayKey>.json 天/段/条三级；日记 diaries/<dayKey>.json 天级）。
//
// 数据契约：
//   log-details/<dayKey>.json  →  { date, overview, sections, userNotes, tags:[...], ... }
//       overview 顶层 tags = 天级；sections[i].tags = 段级；sections[i].bullets[j].tags = 条级
//   diaries/<dayKey>.json      →  { ..., tags:[...] }（天级）
//
// 容错铁律（与 customize.js / manual.js / summary.js 一致）：
//   读取文件缺失 / JSON 损坏 / 字段非数组一律回退 []，绝不 throw、绝不影响主流程；
//   写入合并保留（merge 不覆盖）：重组（organizeDay 重建日志）时按 id / start+project 匹配，
//   已匹配段/条与天级标签做并集保留，未匹配旧标签并入天级兜底，绝不丢失。
// 本模块不 require('../main') 与 './summary'，避免循环依赖；只依赖 config + helpers。

var path = require('path');
var fsp = require('fs').promises;
var C = require('../config');
var helpers = require('./helpers');
var DIRENC = require('./dir-encrypt'); // 目录级可选 AES-GCM 加密（P3）：日志详情读写透明加解密

// ── 白名单清洗（单一真源，renderer 端镜像同款正则，需同步维护） ──
// 仅允许：中文 / 字母 / 数字 / _ / - / 空格；其余字符剔除；连续空白压成单个空格。
var TAG_STRIP_RE = /[^0-9A-Za-z_\-一-鿿㐀-䶿豈-﫿 ]/g;
var TAG_WS_RE = /\s+/g;

// 清洗单个标签：非字符串 → ''；剔除白名单外字符；空白归一；首尾修剪。
function sanitizeTag(tag) {
  if (typeof tag !== 'string') return '';
  return tag.replace(TAG_STRIP_RE, '').replace(TAG_WS_RE, ' ').trim();
}

// 清洗并去重标签数组：非法项剔除、去重（保序），返回纯标签字符串数组；非数组 → []。
function cleanTags(arr) {
  if (!Array.isArray(arr)) return [];
  var seen = {};
  var out = [];
  for (var i = 0; i < arr.length; i++) {
    var t = sanitizeTag(arr[i]);
    if (!t) continue;
    if (Object.prototype.hasOwnProperty.call(seen, t)) continue;
    seen[t] = true;
    out.push(t);
  }
  return out;
}

// ── 路径与容错读取 ──

// 当日日志详情文件路径（dataRoot/log-details/<dayKey>.json；dataRoot 运行时切换自动跟随）。
function dayLogPath(dayKey) {
  return path.join(C.LOG_DETAIL_DIR, dayKey + '.json');
}

// 容错读取当日日志详情对象：缺失 / 损坏 / 非对象一律回退 null，绝不 throw。
// [dir-encrypt] 走 DIRENC 透明解密：enabled+unlocked 解密返回；enabled+locked 回退 null（只读）。
async function _readDayLog(dayKey) {
  if (typeof dayKey !== 'string' || !dayKey) return null;
  try {
    var r = await DIRENC.readJson(dayLogPath(dayKey));
    var d = r.value;
    return (d && typeof d === 'object' && !Array.isArray(d)) ? d : null;
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) {
      console.error('[tags._readDayLog] 读取失败，回退 null', dayLogPath(dayKey), helpers._sanitizeError(String(e && e.message ? e.message : e)));
    }
    return null;
  }
}

// 段匹配键（与 main.js _secMatchKey 同口径）：start + '|' + dominantProject
function _secKey(s) {
  return (s && s.start ? s.start : '') + '|' + (s && s.dominantProject ? s.dominantProject : '');
}

// 条匹配键（与 main.js _bulletMatchKey 同口径）：start + '|' + project
function _bulletKey(b) {
  return (b && b.start ? b.start : '') + '|' + (b && b.project ? b.project : '');
}

// 取段 id（缺失回退 'sec-'+下标，与渲染层定位口径一致）
function _secId(sec, idx) {
  return (typeof sec.id === 'string' && sec.id) ? sec.id : 'sec-' + idx;
}

// 取条 id（缺失回退 start + '|' + project，与渲染层 _dayLogNoteRow 定位口径一致）
function _bulletId(b) {
  if (b.id !== undefined && b.id !== null) return String(b.id);
  return ((b && b.start ? b.start : '') + '|' + (b && b.project ? b.project : ''));
}

// ── 读取 ──

// readDayLogTags(dayKey) → Promise<{ day:[], section:{id:[tags]}, bullet:{id:[tags]} }>
// 读取当日日志详情三级标签；缺失 / 损坏一律回退空结构，绝不 throw。
async function readDayLogTags(dayKey) {
  var out = { day: [], section: {}, bullet: {} };
  var log = await _readDayLog(dayKey);
  if (!log) return out;
  out.day = cleanTags(log.tags);
  var sections = Array.isArray(log.sections) ? log.sections : [];
  for (var i = 0; i < sections.length; i++) {
    var sec = sections[i];
    if (!sec || typeof sec !== 'object') continue;
    var sid = _secId(sec, i);
    out.section[sid] = cleanTags(sec.tags);
    if (Array.isArray(sec.bullets)) {
      for (var j = 0; j < sec.bullets.length; j++) {
        var b = sec.bullets[j];
        if (!b || typeof b !== 'object') continue;
        out.bullet[_bulletId(b)] = cleanTags(b.tags);
      }
    }
  }
  return out;
}

// readDayLevelTags(dayKey) → Promise<[]>：仅读取天级标签（log-details 顶层 tags）。
// 供 qa.js 上下文注入 / summary.js 日记天级标签合并使用；缺失回退 []。
async function readDayLevelTags(dayKey) {
  var log = await _readDayLog(dayKey);
  if (!log) return [];
  return cleanTags(log.tags);
}

// ── 写入 ──

// saveDayLogTags(dayKey, level, id, tags) → Promise<{ok, log}|{ok:false,reason}>
// 将某级标签写入当日日志详情：level ∈ day|section|bullet；tags 数组先清洗去重。
// 语义：该级标签整体替换为传入集合（用户经编辑 UI 提交的最终集合）；重组保留逻辑见 mergeOldTags。
// 内部以目标文件路径为锁串行化 read-modify-write（与 manual.js / customize.js 同款），
// 外层调用方可另以 withDayKeyLock 与 organizeDay 互斥（main.js handler 已包）。
async function saveDayLogTags(dayKey, level, id, tags) {
  if (typeof dayKey !== 'string' || !dayKey) return { ok: false, reason: 'invalid_dayKey' };
  if (level !== 'day' && level !== 'section' && level !== 'bullet') return { ok: false, reason: 'invalid_level' };
  var cleaned = cleanTags(tags);
  var p = dayLogPath(dayKey);
  try {
    return await helpers.withFileLock(p, async function () {
      var log = await _readDayLog(dayKey);
      if (!log) return { ok: false, reason: 'no_data' };
      if (level === 'day') {
        log.tags = cleaned;
      } else if (level === 'section') {
        var secs = Array.isArray(log.sections) ? log.sections : [];
        var sec = null;
        for (var si = 0; si < secs.length; si++) {
          var sc = secs[si];
          if (!sc || typeof sc !== 'object') continue;
          // 与 readDayLogTags 同口径：显式 id 优先，缺失回退 'sec-'+下标（_secId）
          if (_secId(sc, si) === id) { sec = sc; break; }
        }
        if (!sec) return { ok: false, reason: 'not_found' };
        sec.tags = cleaned;
      } else {
        var found = null;
        var secs = Array.isArray(log.sections) ? log.sections : [];
        for (var i = 0; i < secs.length && !found; i++) {
          var bullets = secs[i] && Array.isArray(secs[i].bullets) ? secs[i].bullets : [];
          for (var j = 0; j < bullets.length; j++) {
            var b = bullets[j];
            if (!b) continue;
            var matchId = _bulletId(b);
            if (id === matchId || id === b.start) { found = b; break; }
          }
        }
        if (!found) return { ok: false, reason: 'not_found' };
        found.tags = cleaned;
      }
      log.updatedAt = Date.now();
      // [dir-encrypt] 写盘走 DIRENC 原子写：enabled+unlocked 加密落盘；enabled+locked 拒绝（只读）。
      var wr = await DIRENC.atomicWriteJson(p, log);
      if (wr && wr.ok === false && wr.locked) return { ok: false, reason: 'locked' };
      if (wr && wr.ok === false) return { ok: false, reason: 'write_failed', error: wr.error };
      return { ok: true, log: log };
    });
  } catch (e) {
    console.error('[tags.saveDayLogTags] 写入失败', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    return { ok: false, reason: 'write_failed', error: helpers._sanitizeError(String(e && e.message ? e.message : e)) };
  }
}

// ── 重组合并保留（organizeDay 重建日志时调用；禁止覆盖） ──

// 两个标签集合并集（各自清洗去重后）；非数组视为空。
function _mergeTagList(existing, incoming) {
  var cur = Array.isArray(existing) ? existing : [];
  var inc = Array.isArray(incoming) ? incoming : [];
  return cleanTags(cur.concat(inc));
}

// 把 incoming 并入 obj[key]（并集）；合并结果非空才写，否则保留 obj[key] 原样（含 undefined）。
function _mergeInto(obj, key, incoming) {
  var merged = _mergeTagList(obj[key], incoming);
  if (merged.length) obj[key] = merged;
}

// mergeOldTags(newLog, oldLog)：把旧日志的三级标签合并保留进新日志（不覆盖）。
//   · 天级：并集
//   · 段/条级：按 id 或 start+project 匹配后并集；未匹配的旧段/条标签并入天级兜底，绝不丢失。
// 纯同步函数（与 main.js _mergeOldNotes 同构），在 _organizeDayCore 写盘前调用。
function mergeOldTags(newLog, oldLog) {
  if (!newLog || typeof newLog !== 'object' || !oldLog || typeof oldLog !== 'object') return;
  // 天级并集
  if (Array.isArray(oldLog.tags)) _mergeInto(newLog, 'tags', oldLog.tags);

  var oldSections = Array.isArray(oldLog.sections) ? oldLog.sections : [];
  var newSections = Array.isArray(newLog.sections) ? newLog.sections : [];
  if (!oldSections.length || !newSections.length) return;

  var oldSecById = {};
  var oldSecByKey = {};
  var oldBulletByKey = {};
  for (var i = 0; i < oldSections.length; i++) {
    var os = oldSections[i];
    if (!os || typeof os !== 'object') continue;
    if (typeof os.id === 'string' && os.id) oldSecById[os.id] = i;
    var sk = _secKey(os);
    if (sk) oldSecByKey[sk] = i;
    if (Array.isArray(os.bullets)) {
      for (var bj = 0; bj < os.bullets.length; bj++) {
        var ob = os.bullets[bj];
        if (!ob || typeof ob !== 'object') continue;
        if (!Array.isArray(ob.tags) || !ob.tags.length) continue;
        var bkey = _bulletKey(ob);
        if (bkey) oldBulletByKey[bkey] = ob.tags;
      }
    }
  }

  var consumedBulletKeys = {};
  var matchedOldSecIdx = {};
  for (var n = 0; n < newSections.length; n++) {
    var ns = newSections[n];
    if (!ns || typeof ns !== 'object') continue;
    var oldIdx = -1;
    var nsk = _secKey(ns);
    if (nsk && Object.prototype.hasOwnProperty.call(oldSecByKey, nsk)) oldIdx = oldSecByKey[nsk];
    else if (typeof ns.id === 'string' && ns.id && Object.prototype.hasOwnProperty.call(oldSecById, ns.id)) oldIdx = oldSecById[ns.id];
    if (oldIdx >= 0) {
      matchedOldSecIdx[oldIdx] = true;
      var os2 = oldSections[oldIdx];
      if (os2 && typeof os2 === 'object' && Array.isArray(os2.tags)) _mergeInto(ns, 'tags', os2.tags);
    }
    if (Array.isArray(ns.bullets)) {
      for (var nbj = 0; nbj < ns.bullets.length; nbj++) {
        var nb = ns.bullets[nbj];
        if (!nb || typeof nb !== 'object') continue;
        var nbk = _bulletKey(nb);
        if (nbk && Object.prototype.hasOwnProperty.call(oldBulletByKey, nbk)) {
          _mergeInto(nb, 'tags', oldBulletByKey[nbk]);
          consumedBulletKeys[nbk] = true;
        }
      }
    }
  }

  // 未匹配的旧段/条标签 → 并入天级兜底（保留，不丢失）
  var orphan = [];
  for (var oi = 0; oi < oldSections.length; oi++) {
    var os3 = oldSections[oi];
    if (!os3 || typeof os3 !== 'object') continue;
    if (Array.isArray(os3.tags) && os3.tags.length && !matchedOldSecIdx[oi]) {
      for (var ti = 0; ti < os3.tags.length; ti++) orphan.push(os3.tags[ti]);
    }
    if (Array.isArray(os3.bullets)) {
      for (var oj = 0; oj < os3.bullets.length; oj++) {
        var ob3 = os3.bullets[oj];
        if (!ob3 || typeof ob3 !== 'object') continue;
        var obk = _bulletKey(ob3);
        if (obk && Object.prototype.hasOwnProperty.call(oldBulletByKey, obk) && !consumedBulletKeys[obk]) {
          var obTags = oldBulletByKey[obk];
          if (Array.isArray(obTags)) { for (var tj = 0; tj < obTags.length; tj++) orphan.push(obTags[tj]); }
        }
      }
    }
  }
  if (orphan.length) _mergeInto(newLog, 'tags', orphan);
}

// ── 日记天级标签 ──

// mergeDiaryTags(dayKey, diary, prevDiaryTags) → Promise<diary>：
// 生成日记时调用；将当日日志详情天级标签（log.tags）与旧日记既有 tags 合并为并集，
// 写入 diary.tags（仅在合并结果非空时写字段）。绝不覆盖 / 绝不 throw。
async function mergeDiaryTags(dayKey, diary, prevDiaryTags) {
  if (!diary || typeof diary !== 'object') return diary;
  var logTags = await readDayLevelTags(dayKey);
  var prev = Array.isArray(prevDiaryTags) ? prevDiaryTags : (Array.isArray(diary.tags) ? diary.tags : []);
  var merged = _mergeTagList(logTags, prev);
  if (merged.length) diary.tags = merged;
  return diary;
}

module.exports = { sanitizeTag, cleanTags, readDayLogTags, readDayLevelTags, saveDayLogTags, mergeOldTags, mergeDiaryTags };
