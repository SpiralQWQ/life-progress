// handlers/goal-chart.js — 目标达成曲线 (P1) IPC handlers
// 轮2重构：从 main.js _goalChartHandlers 拆出（0 共享状态依赖，纯模块引用）
// 逻辑收敛到 services/goals.js computeProgressSeries（半衰期宽容 tolerance）
const E = require('../engine');
const GOALS = require('../services').goals;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量，随 handler 搬入）

module.exports = {
  async 'goals-progress-series'(data) {
    try {
      const endKey = data && data.dayKey ? String(data.dayKey) : E.todayKey();
      if (!DATE_RE.test(endKey)) return { ok: false, reason: 'invalid_dayKey' };
      const days = data && data.days !== undefined && data.days !== null ? Number(data.days) : 30;
      return { series: await GOALS.computeProgressSeries(endKey, days) };
    } catch (e) { console.error('[goals-progress-series]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};
