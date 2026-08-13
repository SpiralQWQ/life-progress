// handlers/logseq.js — Logseq 导出 (P2) IPC handlers
// 轮2重构：从 main.js _logseqHandlers 拆出（0 共享状态依赖，纯模块引用）
// 逻辑在 services/export/（exportToLogseq / exportRangeToLogseq）
const E = require('../engine');
const EXPORT = require('../services').export;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量，随 handler 搬入）

module.exports = {
  async 'export-to-logseq'(data) {
    try {
      const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
      return { result: await EXPORT.exportToLogseq(dk) };
    } catch (e) { console.error('[export-to-logseq]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  async 'export-range-to-logseq'(data) {
    try {
      const from = data && data.from ? String(data.from) : '';
      const to = data && data.to ? String(data.to) : '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, reason: 'invalid_range' };
      return { result: await EXPORT.exportRangeToLogseq(from, to) };
    } catch (e) { console.error('[export-range-to-logseq]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};
