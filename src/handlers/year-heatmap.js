// handlers/year-heatmap.js — 年度日历热力图 (P1) IPC handlers
// 轮2重构：从 main.js _yearHeatmapHandlers 拆出（0 共享状态依赖，纯模块引用）
// 逻辑收敛到 services/analytics.js getYearHeatmap（60s 内存缓存 + 默认值回退），
// 本 handler 仅做年份参数归一化 + IPC 分发，不承载任何聚合逻辑。
const ANALYTICS = require('../services').analytics;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

module.exports = {
  async 'get-year-heatmap'(data) {
    try {
      const y = Number(data && data.year);
      if (!Number.isInteger(y) || y < 2000 || y > 2100) return { ok: false, reason: 'invalid_year' };
      return { result: await ANALYTICS.getYearHeatmap(y) };
    } catch (e) { console.error('[get-year-heatmap]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};
