// services/log.js — 日志分级工具（轮9：统一 console 日志入口）
// 级别：debug < info < warn < error；默认输出 info 及以上（debug 过滤），可用 setLogLevel 调。
// 用途：新代码统一入口 + 关键日志分级（致命/启动/退出用 _log 分级记录）；
//       不强制替换现有 400 处 console 调用（渐进式，避免大改引入风险）。
// 兼容性：不依赖其他服务模块（最底层，可被 main.js / services / handlers 引用）。
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let _threshold = LEVELS.info;

// 设置输出门槛：'debug'|'info'|'warn'|'error'
function setLogLevel(level) {
  const v = LEVELS[level];
  if (typeof v === 'number') _threshold = v;
}

// 分级日志：_log('error', 'FATAL', '...', err) / _log('info', 'startup', '...')
// 输出格式：[LEVEL] [tag] 消息；error→console.error / warn→console.warn / 其余→console.log
function _log(level, tag, ...args) {
  const v = LEVELS[level];
  if (typeof v !== 'number' || v < _threshold) return;
  let out = '[' + level.toUpperCase() + ']';
  if (tag) out += ' [' + tag + ']';
  for (const a of args) {
    let s;
    try {
      if (a instanceof Error) s = String(a && a.message ? a.message : a);
      else s = (typeof a === 'string') ? a : JSON.stringify(a);
    } catch (e) { s = String(a); }
    out += ' ' + s;
  }
  if (level === 'error') console.error(out);
  else if (level === 'warn') console.warn(out);
  else console.log(out);
}

module.exports = { _log, setLogLevel, LEVELS };
