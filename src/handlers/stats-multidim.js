// handlers/stats-multidim.js — 多维统计命名视图 (P2) IPC handlers
// 轮2重构：从 main.js _statsMultidimHandlers 拆出（依赖 ANALYTICS/STATVIEWS/EXPORT 模块）
// _statsMd* 纯函数随 handler 一起搬入（不依赖共享状态，仅用 DATE_RE 常量），行为不变
const ANALYTICS = require('../services').analytics;
const STATVIEWS = require('../services').statviews;
const EXPORT = require('../services').export;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验（原 main.js 模块常量，随纯函数搬入）

// _STATS_MULTIDIM_GROUPS 常量（原 main.js 模块常量，随 _statsMdGroup 搬入）
const _STATS_MULTIDIM_GROUPS = ['project', 'category', 'tag', 'day', 'week', 'month'];

function _statsMdDayKeys(dks) {
  const out = [];
  if (Array.isArray(dks)) {
    for (let i = 0; i < dks.length && out.length < 366; i++) {
      const dk = dks[i];
      if (typeof dk === 'string' && DATE_RE.test(dk) && out.indexOf(dk) === -1) out.push(dk);
    }
  }
  out.sort();
  return out;
}

// _statsMdGroup / _statsMdFilters 从 main.js 搬入（纯函数，无共享状态依赖）
function _statsMdGroup(g) { return (_STATS_MULTIDIM_GROUPS.indexOf(g) !== -1) ? g : 'day'; }
function _statsMdFilters(f) {
  const src = (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
  return {
    project: (typeof src.project === 'string') ? src.project : '',
    category: (typeof src.category === 'string') ? src.category : '',
    tag: (typeof src.tag === 'string') ? src.tag : '',
    text: (typeof src.text === 'string') ? src.text : ''
  };
}

module.exports = {
  async 'stats-multidim-agg'(data) {
    try {
      const dayKeys = _statsMdDayKeys(data && data.dayKeys);
      const groupBy = _statsMdGroup(data && data.groupBy);
      const filters = _statsMdFilters(data && data.filters);
      const result = await ANALYTICS.aggregateBy(dayKeys, groupBy, filters);
      return { result: result };
    } catch (e) { console.error('[stats-multidim-agg]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  },
  'statviews-list'() {
    return STATVIEWS.listViews().then(function (r) { return { result: r }; }).catch(function (e) {
      console.error('[statviews-list]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    });
  },
  'statviews-save'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    const config = data && data.config;
    return STATVIEWS.saveView(name, config).then(function (r) { return { result: r }; }).catch(function (e) {
      console.error('[statviews-save]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    });
  },
  'statviews-delete'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    return STATVIEWS.deleteView(name).then(function (r) { return { result: r }; }).catch(function (e) {
      console.error('[statviews-delete]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) };
    });
  },
  async 'stats-snapshot-export'(data) {
    try {
      const opts = (data && typeof data === 'object') ? data : {};
      const result = await EXPORT.exportStatsSnapshot({
        from: (typeof opts.from === 'string') ? opts.from : '',
        to: (typeof opts.to === 'string') ? opts.to : '',
        groupBy: _statsMdGroup(opts.groupBy),
        filters: _statsMdFilters(opts.filters),
        viewName: (typeof opts.viewName === 'string') ? opts.viewName : ''
      });
      return { result: result };
    } catch (e) { console.error('[stats-snapshot-export]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
  }
};
