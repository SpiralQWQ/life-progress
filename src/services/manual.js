// manual.js — 手动补记：屏幕之外 / 非截图时段的活动记录
//
// 数据模型：每条手动笔记 = { id, start:"HH:mm", end:"HH:mm", title, content, createdAt }
// 落盘于 <dataRoot>/manual-notes/<dayKey>.json（= { notes:[...] }），
// 目录 = path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes')，与 log-details / user-custom
// 同为 dataRoot 的兄弟子目录。每次调用实时求值路径，dataRoot 运行时切换后自动跟随。
//
// 容错铁律（与 customize.js / summary.js 一致）：读取文件缺失 / JSON 损坏一律返回空结构，
// 绝不 throw、绝不影响主流程。

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const C = require('../config');
const helpers = require('./helpers'); // helpers.js 位于 services/ 目录（summary.js / analytics.js 同用 ./helpers）

// HH:mm 严格校验（零填充，00:00–23:59）；两组捕获分别取 时/分
const _HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// 手动补记数据根目录：dataRoot/manual-notes（由 C.LOG_DETAIL_DIR 反推的兄弟目录）。
// 每次调用实时求值，dataRoot 运行时切换后自动跟随，绝不硬编码绝对路径。
function manualNotesDir() {
  return path.join(C.LOG_DETAIL_DIR, '..', 'manual-notes');
}

// 容错读取单个日期的原始笔记数组：缺失 / JSON 损坏 / 非 {notes:[...]} 一律回退 []，绝不 throw。
// 文件尚未创建（ENOENT）属预期状态，静默回退；仅 JSON 损坏等真实异常才记日志，避免每次读取刷屏。
async function _readRawNotes(dayKey) {
  const p = path.join(manualNotesDir(), dayKey + '.json');
  try {
    const raw = await fsp.readFile(p, 'utf-8');
    const obj = JSON.parse(raw);
    return (obj && Array.isArray(obj.notes)) ? obj.notes : [];
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) {
      console.error('[manual._readRawNotes] 读取失败，回退空列表', p, helpers._sanitizeError(String(e && e.message ? e.message : e)));
    }
    return [];
  }
}

// HH:mm → 当天分钟数（0–1439）；非法返回 -1。
function _hmToMin(hhmm) {
  const m = _HHMM_RE.exec(hhmm);
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}


// 规范化单条原始笔记为 list 形态；结构非法（非对象 / start 非合法 HH:mm）返回 null。
function _normalizeNote(n) {
  if (!n || typeof n !== 'object') return null;
  const start = typeof n.start === 'string' ? n.start.trim() : '';
  // 兼容单时段遗留/导入笔记：缺失或非法 end 视为与 start 相同（start 也缺失时退回哨兵 '00:00'），
  // 避免这类笔记被 listManualNotes 静默丢弃、deleteManualNote 无 id 可匹配、addManualNote 反复重写，
  // 在 manual-notes/<dayKey>.json 里累积成不可见且无法清理的僵尸条目。
  const end = typeof n.end === 'string' && _HHMM_RE.test(n.end.trim()) ? n.end.trim() : (start || '00:00');
  if (!_HHMM_RE.test(start)) return null;
  return {
    id: (typeof n.id === 'string' && n.id) ? n.id : 'corrupt',
    start: start,
    end: end,
    title: typeof n.title === 'string' ? n.title : '',
    content: typeof n.content === 'string' ? n.content : '',
    createdAt: (typeof n.createdAt === 'string' || typeof n.createdAt === 'number') ? n.createdAt : 0
  };
}

// 按 start 升序排序；start 相同再按 createdAt 升序（保证稳定顺序）。
function _sortByStart(a, b) {
  if (a.start !== b.start) return a.start < b.start ? -1 : 1;
  const at = typeof a.createdAt === 'number' ? a.createdAt : 0;
  const bt = typeof b.createdAt === 'number' ? b.createdAt : 0;
  return at === bt ? 0 : (at < bt ? -1 : 1);
}

// listManualNotes(dayKey) → Promise<[{id,start,end,title,content,createdAt}]>
// 按 start 升序返回当日全部手动补记；缺失 / 损坏返回 []，绝不 throw。
async function listManualNotes(dayKey) {
  if (typeof dayKey !== 'string' || !dayKey) return [];
  const raw = await _readRawNotes(dayKey);
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const n = _normalizeNote(raw[i]);
    if (!n) continue;
    if (n.id === 'corrupt') n.id = n.start + '|' + i; // 缺失 id 的旧数据：用 start+下标补齐，保证可定位
    out.push(n);
  }
  out.sort(_sortByStart);
  return out;
}

// addManualNote(dayKey, note) → Promise<{ok,note}>：note={start,end,title,content}
// start/end 用 HH:mm 校验（非法返回 {ok:false,reason}）；id = start+"|"+Date.now；
// 原子写 <dataRoot>/manual-notes/<dayKey>.json（={notes:[...]}）。
async function addManualNote(dayKey, note) {
  if (typeof dayKey !== 'string' || !dayKey) return { ok: false, reason: 'invalid_daykey' };
  const n = (note && typeof note === 'object') ? note : {};
  const start = typeof n.start === 'string' ? n.start.trim() : '';
  const end = typeof n.end === 'string' ? n.end.trim() : '';
  if (!_HHMM_RE.test(start)) return { ok: false, reason: 'invalid_start' };
  if (!_HHMM_RE.test(end)) return { ok: false, reason: 'invalid_end' };
  const title = typeof n.title === 'string' ? n.title : '';
  const content = typeof n.content === 'string' ? n.content : '';

  const entry = {
    id: start + '|' + Date.now(),
    start: start,
    end: end,
    title: title,
    content: content,
    createdAt: Date.now()
  };
  const p = path.join(manualNotesDir(), dayKey + '.json');
  // 共享 helpers.updateJsonFile：mkdir → withFileLock(read-modify-write) → 原子写盘 → {ok}，
  // 锁键 = 目标文件路径（与 customize.js setOverride 同款），并发 add 对同一日期排队执行。
  return helpers.updateJsonFile(p, function () { return _readRawNotes(dayKey); }, function (raw) {
    const all = raw.slice();
    all.push(entry);
    // start/createdAt 在 add 路径已 trim + HH:mm 校验，raw 亦为历史 add 产物，
    // 直接复用 _sortByStart 对原始对象排序，免去 keyed 包装数组与二次 map。
    all.sort(_sortByStart);
    return { data: { notes: all }, result: { ok: true, note: entry } };
  }, 'manual.addManualNote');
}

// deleteManualNote(dayKey, id) → Promise<{ok}>；id 不存在返回 {ok:false,reason:'not_found'}。
async function deleteManualNote(dayKey, id) {
  if (typeof dayKey !== 'string' || !dayKey) return { ok: false, reason: 'invalid_daykey' };
  if (typeof id !== 'string' || !id) return { ok: false, reason: 'invalid_id' };
  const p = path.join(manualNotesDir(), dayKey + '.json');
  // 与 addManualNote 同理：以目标文件路径为锁键串行化 read-modify-write，
  // 并发 add/delete 对同一日期的写入排队执行，防止丢失更新。
  return helpers.updateJsonFile(p, function () { return _readRawNotes(dayKey); }, function (raw) {
    // 与 listManualNotes 同一 id 口径：先规范化、缺失 id 用 start+下标补齐，再按 id 过滤；
    // 否则旧版无 id 笔记在列表中被回填成 "start|i"，而原始文件里没有该 id，永远删不掉。
    const filtered = [];
    for (let i = 0; i < raw.length; i++) {
      const n = _normalizeNote(raw[i]);
      let effId = null;
      if (n) {
        effId = (n.id === 'corrupt' ? n.start + '|' + i : n.id);
      } else if (raw[i] && typeof raw[i] === 'object' && typeof raw[i].start === 'string') {
        // 归一化失败（start 非法/缺失）时回退匹配原始 start 字段（start 或 start|下标），
        // 让遗留单时段/异常笔记也能被定位删除，避免文件里残留不可清理的僵尸条目。
        const rawStart = raw[i].start.trim();
        if (id === rawStart || (rawStart && id === rawStart + '|' + i)) effId = id;
      }
      if (effId === id) continue;
      filtered.push(raw[i]);
    }
    if (filtered.length === raw.length) return { skip: { ok: false, reason: 'not_found' } };
    return { data: { notes: filtered }, result: { ok: true } };
  }, 'manual.deleteManualNote');
}



module.exports = { listManualNotes, addManualNote, deleteManualNote };
