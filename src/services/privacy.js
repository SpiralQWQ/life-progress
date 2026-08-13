// privacy.js — 隐私排除列表执行层（P2）：进程名 / 窗口关键词整条排除 + PII 正则打码
//
// 依赖：
//   ../config        → C：getExclusionList / getExclusionVersion（排除列表单一真源）
//   ./helpers        → _sanitizeError（customize.maskSensitive 缺失时的兜底打码）
//   ./customize      → maskSensitive（既有手机号/卡号/邮箱打码，懒加载，缺失时降级）
//
// 设计（借鉴 screenpipe 排除列表 + PII 过滤思路：先本地后云端）：
//   - 进程名 / 窗口关键词命中 → 整条记录剔除（不进 GLM 请求、不落导出，由调用方丢弃）；
//   - PII 正则集合命中 → 文本内原地打码为 ***（复用 customize.maskSensitive 三件套 +
//     用户追加的 piiRegex，重复打码幂等无害）。
// 本模块不做任何持久化；配置读取一律默认值回退、绝不 throw（容错铁律）。
// 本模块不 require('../main')，不承载 IPC/UI 逻辑。

var C = require('../config');
var helpers = require('./helpers');

// customize（并行 Agent 新建模块）：缺失/损坏时降级，不阻断模块加载
var customize = null;
try { customize = require('./customize'); } catch (e) { customize = null; }

// ── PII 正则编译缓存：以 config 版本号为键（setExclusionList 递增），避免每次调用重编译 ──
// ReDoS 防护：piiRegex 来自用户配置 / 可能被篡改的快照（不可信输入），编译前做安全校验。
// 拒绝「分组内含量词或分支、且紧跟无界量词/计数重复」的灾难性回溯模式（如 (a+)+$），并限制总长度。
var _MAX_PII_REGEX_LEN = 200;
var _UNSAFE_PII_RE =
  /\([^)]*[+*][^)]*\)\s*\{|\([^)]*(?:[+*?]|\|)[^)]*\)\s*(?:[+*?]|\{\d*,\})/;
function _isSafeRegexSource(src) {
  if (typeof src !== 'string' || !src) return false;
  if (src.length > _MAX_PII_REGEX_LEN) return false;
  var s = src.replace(/\\./g, '').replace(/\[[^\]]*\]/g, '');
  return !_UNSAFE_PII_RE.test(s);
}
var _piiCache = { version: -1, re: [] };
function _piiRegexes() {
  var v = C.getExclusionVersion();
  if (_piiCache.version !== v) {
    var list = C.getExclusionList();
    var arr = Array.isArray(list.piiRegex) ? list.piiRegex : [];
    var re = [];
    for (var i = 0; i < arr.length; i++) {
      if (!_isSafeRegexSource(arr[i])) continue; // 非法 / 超长 / 可灾难回溯模式 → 跳过，不入编译
      try { re.push(new RegExp(arr[i], 'g')); } catch (e) { /* 非法正则跳过 */ }
    }
    _piiCache = { version: v, re: re };
  }
  return _piiCache.re;
}

// 对单个文本做 PII 打码：① 复用 customize.maskSensitive（手机号/卡号/邮箱，缺失回退 _sanitizeError）；
// ② 应用 config 排除列表中的全部 PII 正则（默认含三件套 → 与①同源，重复打码幂等无害）。
// 打码阶段带输入长度护栏：超限截尾后再跑正则，配合上方的 ReDoS 校验，保证单个恶意模式无法冻结主进程。
var _MAX_MASK_TEXT_LEN = 200000;
function maskText(text) {
  if (text === undefined || text === null) return '';
  if (typeof text !== 'string') return text;
  var s = text;
  var maskApplied = false; // customize.maskSensitive 是否实际执行（内含 7 条默认 PII 正则）
  if (customize && typeof customize.maskSensitive === 'function') {
    try { s = customize.maskSensitive(s); maskApplied = true; } catch (e) { /* 回退 */ }
  } else {
    try { s = helpers._sanitizeError(s); } catch (e) { /* 回退原文 */ }
  }
  // 性能（redundant-compute）：默认配置（getExclusionVersion()===0）时 config 的 piiRegex 恰为
  // DEFAULT_PII_PATTERNS 拷贝，与 maskSensitive 内嵌的 7 条默认正则完全同源、已在上方应用过。
  // 若 maskApplied 成立 → 跳过二次循环（热路径文本免去 7 次重复正则扫描）；否则（customize 缺失
  // 降级 _sanitizeError、或用户自定义过排除列表 version>0）仍需跑全部配置正则：maskSensitive 只
  // 覆盖默认三件套，配置追加项必须在此补跑，默认项重复打码幂等无害。
  var re = (maskApplied && C.getExclusionVersion() === 0) ? [] : _piiRegexes();
  if (re.length && s.length > _MAX_MASK_TEXT_LEN) {
    s = s.slice(0, _MAX_MASK_TEXT_LEN); // 长度护栏：超长文本截尾（防御性；真实 OCR 单屏远低于此）
  }
  for (var i = 0; i < re.length; i++) {
    try { s = s.replace(re[i], '***'); } catch (e) { /* 单条正则失败不阻断 */ }
  }
  return s;
}

// ── 排除词小写缓存：以 config 版本号为键（setExclusionList 递增），避免每次调用重新切片 + toLowerCase ──
var _exclCache = { version: -1, processNames: [], windowKeywords: [] };
function _exclusionLists() {
  var v = C.getExclusionVersion();
  if (_exclCache.version !== v) {
    var list = C.getExclusionList();
    var p = Array.isArray(list.processNames) ? list.processNames : [];
    var w = Array.isArray(list.windowKeywords) ? list.windowKeywords : [];
    var pl = [];
    for (var i = 0; i < p.length; i++) {
      if (typeof p[i] === 'string' && p[i]) pl.push(p[i].toLowerCase());
    }
    var wl = [];
    for (var j = 0; j < w.length; j++) {
      if (typeof w[j] === 'string' && w[j]) wl.push(w[j].toLowerCase());
    }
    _exclCache = { version: v, processNames: pl, windowKeywords: wl };
  }
  return _exclCache;
}

// 命中排除列表（进程名 / 窗口关键词）→ true：整条记录应被排除（子串匹配，大小写不敏感）。
function isExcludedText(text) {
  if (typeof text !== 'string' || !text) return false;
  var low = text.toLowerCase();
  var excl = _exclusionLists();
  var p = excl.processNames;
  for (var i = 0; i < p.length; i++) {
    if (low.indexOf(p[i]) !== -1) return true;
  }
  var w = excl.windowKeywords;
  for (var j = 0; j < w.length; j++) {
    if (low.indexOf(w[j]) !== -1) return true;
  }
  return false;
}

// 云端安全文本：命中排除列表 → 返回 null（调用方整条丢弃）；否则 PII 打码后返回。
// 先判排除（基于原文，排除词不被打码影响）再打码。
function sanitizeForCloud(text) {
  if (typeof text !== 'string') return text;
  if (isExcludedText(text)) return null;
  return maskText(text);
}

// 数组版 sanitizeForCloud：逐项处理，命中的剔除，返回新数组（绝不修改入参）。
function sanitizeForCloudItems(texts) {
  if (!Array.isArray(texts)) return [];
  var out = [];
  for (var i = 0; i < texts.length; i++) {
    var t = sanitizeForCloud(texts[i]);
    if (t !== null && t !== undefined) out.push(t);
  }
  return out;
}

// 从记录对象提取文本指纹（覆盖摘要块 / 日记 / 日志详情 bullet 的常见文本字段，
// 用于「整条排除」判定与嵌套递归；非字符串/数组字段安全跳过）。
function fingerprint(rec) {
  if (!rec || typeof rec !== 'object') return '';
  var parts = [];
  var keys = ['project', 'description', 'title', 'summary', 'dominantProject', 'autoSummary', 'name', 'text'];
  for (var i = 0; i < keys.length; i++) {
    if (typeof rec[keys[i]] === 'string' && rec[keys[i]]) parts.push(rec[keys[i]]);
  }
  var arrKeys = ['software', 'top3', 'highlights', 'ocrText', 'keywords', 'tags'];
  for (var a = 0; a < arrKeys.length; a++) {
    if (Array.isArray(rec[arrKeys[a]])) parts.push(rec[arrKeys[a]].join(' '));
  }
  return parts.join(' ');
}

// 摘要块数组排除过滤：命中（进程名/窗口关键词）的块整条剔除；返回新数组，绝不修改入参。
function filterBlocksExcluded(blocks) {
  if (!Array.isArray(blocks)) return blocks;
  var out = [];
  for (var i = 0; i < blocks.length; i++) {
    var b = blocks[i];
    if (!b || typeof b !== 'object') { out.push(b); continue; }
    if (isExcludedText(fingerprint(b))) continue; // 命中排除 → 剔除
    out.push(b);
  }
  return out;
}

// 通用排除过滤：数组（摘要块列表）→ 过滤剔除；单个日记/记录对象 → 命中返回 null。
function filterExcluded(data) {
  if (Array.isArray(data)) return filterBlocksExcluded(data);
  if (data && typeof data === 'object') {
    return isExcludedText(fingerprint(data)) ? null : data;
  }
  return data;
}

// 日志详情 log 对象排除过滤：sections[].bullets[] 逐条剔除 + 段内文本命中 → 整段剔除；
// 返回浅拷贝副本，绝不修改原始 log。
function filterLogExcluded(log) {
  if (!log || typeof log !== 'object' || Array.isArray(log)) return log;
  var out = {};
  for (var k in log) out[k] = log[k];
  if (Array.isArray(out.sections)) {
    var kept = [];
    for (var si = 0; si < out.sections.length; si++) {
      var sec = out.sections[si];
      if (!sec || typeof sec !== 'object') { kept.push(sec); continue; }
      var secCopy = {};
      for (var sk in sec) secCopy[sk] = sec[sk];
      if (Array.isArray(secCopy.bullets)) {
        secCopy.bullets = filterBlocksExcluded(secCopy.bullets);
      }
      // 段内文本（标题/自动摘要/项目）命中排除 → 整段剔除；剔除后无 bullet → 段也剔除
      if (isExcludedText(fingerprint(secCopy))) continue;
      if (Array.isArray(secCopy.bullets) && secCopy.bullets.length === 0) continue;
      kept.push(secCopy);
    }
    out.sections = kept;
  }
  return out;
}

module.exports = {
  maskText,
  isExcludedText,
  sanitizeForCloud,
  sanitizeForCloudItems,
  fingerprint,
  filterBlocksExcluded,
  filterExcluded,
  filterLogExcluded,
};
