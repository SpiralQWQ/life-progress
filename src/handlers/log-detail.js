// handlers/log-detail.js — 日志详情页 (P1) IPC handlers
// 高风险专项拆分：从 main.js _logDetailHandlers 拆出（ctx 注入 E/loadDayLog/organizeDay/_saveDayLogNote）
const DIRENC = require('../services').dirEncrypt; // 目录级可选 AES-GCM 加密：日记读取透明解密
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;
const C = require('../config'); // setAutoOrganizeLog 开关
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量）


module.exports = function createHandlers(ctx) {
  const { E, loadDayLog, organizeDay, _saveDayLogNote, settings, saveSettings, _invalidateSettingsCache } = ctx;
  return {

  async 'get-day-log'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    // [dir-encrypt] enabled+locked → 只读：返回 null + locked 标志（不崩溃，渲染层可提示）
    const _encLocked = DIRENC.isEnabled() && !DIRENC.isUnlocked();
    return { log: _encLocked ? null : await loadDayLog(dk), locked: _encLocked };
  },
  async 'organize-day'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    try {
      const log = await organizeDay(dk);
      if (!log) return { ok: false, reason: 'no_data' };
      return { ok: true, log };
    } catch (e) { return { ok: false, reason: 'organize_failed', error: _safeErrMsg(e) }; }
  },
  async 'save-day-log-note'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    const level = data && data.level;
    if (level !== 'day' && level !== 'section' && level !== 'bullet') return { ok: false, reason: 'invalid_level' };
    const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
    const text = data && typeof data.text === 'string' ? data.text : '';
    return _saveDayLogNote(dk, level, id, text);
  },
  // 自动整理每日 10 分钟小结开关（默认开启）：持久化 settings.json 重启恢复；
  // 渲染层经 data.enabled=true/false 切换，返回当前生效状态供开关回显
  async 'set-auto-organize-log'(data) {
    try {
      const enabled = !!(data && data.enabled);
      const res = C.setAutoOrganizeLog(enabled);
      if (res) {
        settings.autoOrganizeLog = enabled;
        _invalidateSettingsCache();
        await saveSettings();
      }
      return { ok: res === true, enabled: C.autoOrganizeLog };
    } catch (e) { console.error('[set-auto-organize-log]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }

  };
};
