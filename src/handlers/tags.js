// handlers/tags.js — 自由标签 (P1 全链路) IPC handlers
// 轮2重构：从 main.js _tagsHandlers 拆出（0 共享状态依赖，纯模块引用）
// 逻辑收敛到 services/tags.js（saveDayLogTags，三级标签读写 + 重组合并保留）
const E = require('../engine');
const TAGS = require('../services').tags;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量，随 handler 搬入）

module.exports = {
  async 'save-day-log-tags'(data) {
    const dk = data && data.dayKey ? String(data.dayKey) : E.todayKey();
    if (!DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    const level = data && data.level;
    if (level !== 'day' && level !== 'section' && level !== 'bullet') return { ok: false, reason: 'invalid_level' };
    const id = data && data.id !== undefined && data.id !== null ? String(data.id) : '';
    const tags = data && Array.isArray(data.tags) ? data.tags : [];
    return E.withDayKeyLock(dk, function () { return TAGS.saveDayLogTags(dk, level, id, tags); });
  }
};
