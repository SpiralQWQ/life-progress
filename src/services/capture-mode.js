// capture-mode.js — 事件驱动采集模式（补充采集源，默认关）
//
// 采集模式两种：
//   timer（默认）：沿用既有 20s 定时采集，行为与历史版本完全一致，零额外开销。
//   event（变化触发）：借鉴 screenpipe 事件驱动 + ShareX AutoCapture 思路——
//     · 空闲期：主进程用 powerMonitor.getSystemIdleTime() 检测输入活动，系统空闲达到
//       IDLE_SKIP_SECONDS 秒即跳过本轮（不截图、不调用分析 API、不写盘），降 CPU/存储；
//     · 变化触发：非空闲时用低成本小缩略图哈希探测屏幕变化，连续 STATIC_PROBE_TOLERANCE
//       次无变化视为静态屏跳过；屏幕变化（活动恢复）时恢复完整截图。
// 本模块只承载"决策逻辑"（纯函数 + 常量），不 require Electron / fs / 主进程，
// 由 main.js tick() 传入探测参数并应用决策；不改变 JSON 存储格式。
// 容错铁律（与 theme.js / manual.js 一致）：任何非法 / 缺失 / 非字符串输入一律回退默认值，绝不 throw。

var crypto = require('crypto');

var DEFAULT_MODE = 'timer';
var VALID_MODES = ['timer', 'event'];
var IDLE_SKIP_SECONDS = 60;      // 系统空闲达到该秒数 → event 模式跳过本轮（长时间无输入即视为空闲）
var STATIC_PROBE_TOLERANCE = 2;  // 连续 N 次探测屏幕无变化 → 视为静态屏跳过（默认 2 次 ≈ 40s 静态）
var STATIC_FORCE_INTERVAL = 5 * 60 * 1000; // 静态屏兜底：距上次强制分析达到该间隔 → 强制分析一次（防"看同一篇文档"被漏记）

// 归一化采集模式：非字符串 / 非法值 → DEFAULT_MODE（'timer'）；'event' 原样返回（小写）。
function normalizeMode(value) {
  if (typeof value === 'string') {
    var v = value.toLowerCase();
    for (var i = 0; i < VALID_MODES.length; i++) {
      if (v === VALID_MODES[i]) return v;
    }
  }
  return DEFAULT_MODE;
}

// 空闲判定：mode 非 event → 恒不空闲跳过；event 且 idleSeconds >= 阈值 → 跳过。
// idleSeconds 非有限数（NaN/Infinity/undefined）按"不空闲"处理（保守视为活跃，不误跳）。
function isIdleSkip(mode, idleSeconds) {
  if (normalizeMode(mode) !== 'event') return false;
  if (typeof idleSeconds !== 'number' || !isFinite(idleSeconds)) return false;
  return idleSeconds >= IDLE_SKIP_SECONDS;
}

// 静态屏判定：mode 非 event → 恒不静态跳过；event 且连续无变化次数达到容差 → 跳过。
function isStaticSkip(mode, consecutiveUnchanged) {
  if (normalizeMode(mode) !== 'event') return false;
  return typeof consecutiveUnchanged === 'number' && consecutiveUnchanged >= STATIC_PROBE_TOLERANCE;
}

// 小缩略图 toBitmap() 原始 RGBA buffer → 低开销哈希（仅用于同/异判定，非加密用途）。
// 空 / 非 Buffer 输入返回 ''（调用方把空哈希当作"已变化"处理 → 不误跳）。
// 必须用 Buffer.isBuffer 判定：此前仅查 length 时，带数字 length 的普通对象（如 {length:5}）
// 会通过守卫后让 crypto.update 抛 ERR_INVALID_ARG_TYPE，违反「绝不 throw」铁律。
// 同步 MD5 边界：hashProbe 为纯函数，main.js 唯一调用方传 96×54 缩略图 RGBA（≈20KB），
// 单次原生 MD5 为微秒级、不阻塞事件循环；对超上限的畸形大 buffer 直接放弃哈希按"已变化"
// 处理（返回 ''），避免极端输入下同步哈希长时间占住主进程事件循环。
var _HASH_PROBE_MAX_INPUT = 8 * 1024 * 1024; // 8MB：远大于真实缩略图，仅拦截病态输入
function hashProbe(bitmapBuffer) {
  if (!Buffer.isBuffer(bitmapBuffer) || bitmapBuffer.length === 0) return '';
  if (bitmapBuffer.length > _HASH_PROBE_MAX_INPUT) return '';
  try { return crypto.createHash('md5').update(bitmapBuffer).digest('hex'); }
  catch (e) { return ''; }
}

// 综合决策（事件驱动判定入口）：
//   opts = { mode, idleSeconds, consecutiveUnchanged }
// 返回 { shouldCapture, reason }；reason === '' 表示应采集，否则为跳过原因（'idle' / 'static'）。
// timer 模式恒返回 { shouldCapture: true, reason: '' } —— 行为与历史版本完全一致。
function decideCapture(opts) {
  var mode = normalizeMode(opts && opts.mode);
  if (mode === 'event') {
    if (isIdleSkip(mode, opts && opts.idleSeconds)) return { shouldCapture: false, reason: 'idle' };
    if (isStaticSkip(mode, opts && opts.consecutiveUnchanged)) return { shouldCapture: false, reason: 'static' };
  }
  return { shouldCapture: true, reason: '' };
}

module.exports = {
  DEFAULT_MODE: DEFAULT_MODE,
  VALID_MODES: VALID_MODES.slice(),
  IDLE_SKIP_SECONDS: IDLE_SKIP_SECONDS,
  STATIC_PROBE_TOLERANCE: STATIC_PROBE_TOLERANCE,
  STATIC_FORCE_INTERVAL: STATIC_FORCE_INTERVAL,
  normalizeMode: normalizeMode,
  isIdleSkip: isIdleSkip,
  isStaticSkip: isStaticSkip,
  hashProbe: hashProbe,
  decideCapture: decideCapture,
};
